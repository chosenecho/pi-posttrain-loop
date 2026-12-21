import { nonEmpty } from "../shared/schema.js";
import {
  attachNegativeToolDeclaration,
  buildSampleToolDefinitions,
  buildToolStepMessages,
  pickWebSearchToolVariant,
} from "../shared/tool-schema.js";
import {
  type DedupPolicy,
  type ToolDefinition,
  type TrainingMessage,
} from "../shared/types.js";
import { createSeededRng, sha256Hex, shuffleInPlace } from "../shared/utils.js";
import {
  SOURCE_PROFILES,
  computeBatchStats,
  countContentChars,
  inferThinkTier,
  type CotBatchStats,
  type ProfileFilter,
  type RuleCheckMetrics,
  type SourceProfile,
  type ThinkTier,
  type TraceStatInput,
} from "./checks.js";
import {
  CotStore,
  type CandidateTurn,
  type CotRunRecord,
  type TraceWithContext,
} from "./store.js";

export type CotExportFormat = "reasoning_content" | "inline";

export const COT_TRAINING_PROJECTION_VERSION = "cot-tools-omit-native-v1";
const TOOL_THOUGHT_POLICY = "omit" as const;

export type CotTrainingMessage = TrainingMessage;

export interface CotTrainingSampleLine {
  tools?: ToolDefinition[];
  messages: CotTrainingMessage[];
}

export interface CotExportRecord {
  resultId: number;
  sourceRunId: number;
  sourceProfile: SourceProfile;
  questionId: number;
  materialId: number;
  videoKey: string;
  turnNo: number;
  turnCount: number;
  attemptId: number;
  cotRunId: number;
  lengthTier: ThinkTier;
  sample: CotTrainingSampleLine;
}

export interface CotExportOptions {
  /** Specific cot_run_id; omit to use the latest passed trace per attempt_id across all CoT runs. */
  cotRunId?: number;
  combo?: string;
  allFormal?: boolean;
  runIds?: number[];
  excludeRunIds?: number[];
  profile?: ProfileFilter;
  /** Expanded mode selects target turns; complete mode selects dialogues by the final answer's tier. */
  tiers?: ThinkTier[];
  dedup?: DedupPolicy;
  minTurns?: number;
  maxTurns?: number;
  /** Default true: expands multi-turn dialogues into per-turn samples (history pure text, only final turn carries CoT). */
  expandTurns?: boolean;
  /** Default "inline": embeds `<think>\n...\n</think>\n\n` in content (required by ms-swift 4.6.0 Qwen3_8Template); "reasoning_content" is for direct HF apply_chat_template. */
  format?: CotExportFormat;
  systemPrompt?: string;
  shuffle?: boolean;
  seed?: number;
  valRatio?: number;
  /** Randomize generic web_search tool name/parameters per sample (default true). */
  generalizeTools?: boolean;
  /** Ratio [0, 1] of non-search samples that also carry a generic `tools` declaration without calling tools (default 0; only applies when alwaysDeclareSearch is false). */
  negativeToolsRatio?: number;
  /** Declare `web_search` in every exported sample's `tools` array (default true). */
  alwaysDeclareSearch?: boolean;
}

export interface CotExportResult {
  train: CotExportRecord[];
  val: CotExportRecord[];
  skippedMissingTurns: number;
  skippedDialogues: number;
  skippedTierDialogues: number;
  skippedIncompleteDialogues: number;
  includedSourceRunIds: number[];
  includedCotRunIds: number[];
  profileDistribution: Record<SourceProfile, number>;
  turnNoDistribution: Record<number, number>;
  tierDistribution: Record<ThinkTier, number>;
  materialCount: number;
  trainVideoCount: number;
  valVideoCount: number;
  expandTurns: boolean;
  format: CotExportFormat;
  toolThoughtPolicy: "omit";
  /** Nonblank native thoughts on steps actually included in the training projection. */
  omittedNativeToolThoughts: number;
  replacementToolThoughts: number;
  trainingProjectionVersion: string;
}

export function formatAssistantWithCot(
  content: string,
  reasoning: string,
  format: CotExportFormat,
): CotTrainingMessage {
  const cleanReasoning = reasoning.trim();
  if (format === "inline") {
    return {
      role: "assistant",
      content: `<think>\n${cleanReasoning}\n</think>\n\n${content}`,
    };
  }
  return {
    role: "assistant",
    reasoning_content: cleanReasoning,
    content,
  };
}

export function formatCotJsonl(samples: CotTrainingSampleLine[]): string {
  if (samples.length === 0) return "";
  return samples.map((sample) => JSON.stringify(sample)).join("\n") + "\n";
}

/**
 * Exports ms-swift-ready CoT training JSONL from unified SQLite.
 *
 * When `expandTurns` is true (recommended for Qwen thinking models with `ms-swift --loss_scale last_round`),
 * a K-turn dialogue is expanded into up to K samples where prior assistant turns are pure content
 * (zero `<think>` / `reasoning_content`) and only the final assistant turn carries the backfilled CoT.
 */
export function buildCotExportDataset(
  store: Pick<CotStore, "getCotRun" | "queryCandidateTurns" | "getPassedCotMap">,
  options: CotExportOptions = {},
): CotExportResult {
  const expandTurns = options.expandTurns ?? true;
  const format: CotExportFormat = options.format ?? "inline";
  if (format !== "reasoning_content" && format !== "inline") {
    throw new Error("format 必须为 reasoning_content 或 inline");
  }
  if (options.valRatio !== undefined && (!Number.isFinite(options.valRatio) || options.valRatio <= 0 || options.valRatio >= 1)) {
    throw new Error("valRatio 必须是 (0, 1) 之间的小数");
  }
  const systemPrompt = options.systemPrompt !== undefined ? nonEmpty(options.systemPrompt, "systemPrompt") : undefined;

  if (options.cotRunId !== undefined) {
    const run = store.getCotRun(options.cotRunId);
    if (!run) {
      throw new Error(`未找到 cot_run_id=${options.cotRunId}`);
    }
  }

  const passedMap = store.getPassedCotMap(options.cotRunId, options.combo);
  const turns = store.queryCandidateTurns({
    passedAttempts: options.cotRunId === undefined ? undefined : passedMap,
    allFormal: options.allFormal,
    runIds: options.runIds,
    excludeRunIds: options.excludeRunIds,
    profile: options.profile,
    tiers: expandTurns ? options.tiers : undefined,
    dedup: options.dedup,
    minTurns: options.minTurns,
    maxTurns: options.maxTurns,
    onlyMissing: false,
  });

  const generalizeTools = options.generalizeTools ?? true;
  const alwaysDeclareSearch = options.alwaysDeclareSearch ?? true;
  const negativeToolsRatio = options.negativeToolsRatio ?? 0;
  if (!Number.isFinite(negativeToolsRatio) || negativeToolsRatio < 0 || negativeToolsRatio > 1) {
    throw new Error("negativeToolsRatio 必须是 [0, 1] 之间的小数");
  }
  const toolRng = createSeededRng((options.seed ?? 42) + 2027);
  const records: CotExportRecord[] = [];
  let skippedMissingTurns = 0;
  let skippedDialogues = 0;
  let skippedTierDialogues = 0;
  let skippedIncompleteDialogues = 0;
  let omittedNativeToolThoughts = 0;

  if (expandTurns) {
    for (const turn of turns) {
      const trace = passedMap.get(turn.attemptId);
      if (!trace) {
        skippedMissingTurns++;
        continue;
      }
      const hasTools = Boolean(turn.toolSteps && turn.toolSteps.length > 0);
      const needsToolDefs = hasTools
        || alwaysDeclareSearch
        || turn.sourceProfile === "todo"
        || turn.sourceProfile === "clarify";
      const variant = needsToolDefs ? pickWebSearchToolVariant(toolRng, generalizeTools) : undefined;
      const messages: CotTrainingMessage[] = [];
      if (systemPrompt !== undefined) {
        messages.push({ role: "system", content: systemPrompt });
      }
      // History assistant turns are strictly pure content (never carry prior <think> / reasoning_content)
      for (const h of turn.history) {
        messages.push({ role: h.role, content: h.content });
      }
      messages.push({ role: "user", content: turn.question });
      if (hasTools && variant && turn.toolSteps) {
        omittedNativeToolThoughts += turn.toolSteps.filter((step) => step.preCallThought?.trim()).length;
        messages.push(...buildToolStepMessages(turn.toolSteps, variant, {
          format,
          thoughtPolicy: TOOL_THOUGHT_POLICY,
          callIdPrefix: `t${turn.turnNo}`,
        }));
      }
      messages.push(formatAssistantWithCot(turn.answer, trace.reasoning, format));

      const toolDefs = needsToolDefs
        ? buildSampleToolDefinitions({
            steps: turn.toolSteps ?? [],
            searchVariant: variant,
            profile: turn.sourceProfile,
            alwaysIncludeSearch: alwaysDeclareSearch,
          })
        : [];
      let sample: CotTrainingSampleLine = toolDefs.length > 0
        ? { tools: toolDefs, messages }
        : { messages };
      if (!sample.tools && negativeToolsRatio > 0 && toolRng() < negativeToolsRatio) {
        sample = attachNegativeToolDeclaration(sample, toolRng, generalizeTools);
      }

      records.push({
        resultId: turn.resultId,
        sourceRunId: turn.sourceRunId,
        sourceProfile: turn.sourceProfile,
        questionId: turn.questionId,
        materialId: turn.materialId,
        videoKey: turn.videoKey,
        turnNo: turn.turnNo,
        turnCount: turn.turnCount,
        attemptId: turn.attemptId,
        cotRunId: trace.cotRunId,
        lengthTier: trace.lengthTier,
        sample,
      });
    }
  } else {
    const byResult = new Map<number, CandidateTurn[]>();
    for (const turn of turns) {
      const list = byResult.get(turn.resultId);
      if (list) list.push(turn);
      else byResult.set(turn.resultId, [turn]);
    }
    for (const dialogue of byResult.values()) {
      dialogue.sort((a, b) => a.turnNo - b.turnNo);
      const turnCount = dialogue[0].turnCount;
      const traces = dialogue.map((t) => passedMap.get(t.attemptId));
      const missingTurnCount = Array.from({ length: turnCount }, (_, i) => i + 1)
        .filter((turnNo) => !dialogue.some((turn) => turn.turnNo === turnNo)).length;
      const missingTraceCount = traces.filter((trace) => !trace?.reasoning.trim()).length;
      const isComplete = dialogue.length === turnCount
        && dialogue.every((turn, i) => turn.turnNo === i + 1 && turn.turnCount === turnCount);
      if (!isComplete || missingTraceCount > 0) {
        skippedDialogues++;
        skippedIncompleteDialogues++;
        skippedMissingTurns += missingTurnCount + missingTraceCount;
        continue;
      }
      const finalTurn = dialogue[dialogue.length - 1];
      if (options.tiers?.length && !options.tiers.includes(inferThinkTier(countContentChars(finalTurn.answer)))) {
        skippedDialogues++;
        skippedTierDialogues++;
        continue;
      }
      const hasTools = dialogue.some((t) => Boolean(t.toolSteps && t.toolSteps.length > 0));
      const firstProfile = dialogue[0]?.sourceProfile;
      const needsToolDefs = hasTools
        || alwaysDeclareSearch
        || firstProfile === "todo"
        || firstProfile === "clarify";
      const variant = needsToolDefs ? pickWebSearchToolVariant(toolRng, generalizeTools) : undefined;
      const messages: CotTrainingMessage[] = [];
      if (systemPrompt !== undefined) {
        messages.push({ role: "system", content: systemPrompt });
      }
      for (let i = 0; i < dialogue.length; i++) {
        const turn = dialogue[i];
        const trace = traces[i]!;
        messages.push({ role: "user", content: turn.question });
        if (turn.toolSteps && turn.toolSteps.length > 0 && variant) {
          omittedNativeToolThoughts += turn.toolSteps.filter((step) => step.preCallThought?.trim()).length;
          messages.push(...buildToolStepMessages(turn.toolSteps, variant, {
            format,
            thoughtPolicy: TOOL_THOUGHT_POLICY,
            callIdPrefix: `t${turn.turnNo}`,
          }));
        }
        messages.push(formatAssistantWithCot(turn.answer, trace.reasoning, format));
      }
      const allDialogueSteps = dialogue.flatMap((t) => t.toolSteps ?? []);
      const toolDefs = needsToolDefs
        ? buildSampleToolDefinitions({
            steps: allDialogueSteps,
            searchVariant: variant,
            profile: firstProfile,
            alwaysIncludeSearch: alwaysDeclareSearch,
          })
        : [];
      let sample: CotTrainingSampleLine = toolDefs.length > 0
        ? { tools: toolDefs, messages }
        : { messages };
      if (!sample.tools && negativeToolsRatio > 0 && toolRng() < negativeToolsRatio) {
        sample = attachNegativeToolDeclaration(sample, toolRng, generalizeTools);
      }
      const last = dialogue[dialogue.length - 1];
      const lastTrace = traces[traces.length - 1]!;
      records.push({
        resultId: last.resultId,
        sourceRunId: last.sourceRunId,
        sourceProfile: last.sourceProfile,
        questionId: last.questionId,
        materialId: last.materialId,
        videoKey: last.videoKey,
        turnNo: last.turnCount,
        turnCount: last.turnCount,
        attemptId: last.attemptId,
        cotRunId: lastTrace.cotRunId,
        lengthTier: lastTrace.lengthTier,
        sample,
      });
    }
  }

  const rng = options.seed !== undefined ? createSeededRng(options.seed) : Math.random;
  const allVideoKeys = [...new Set(records.map((r) => r.videoKey))].sort();
  let train: CotExportRecord[];
  let val: CotExportRecord[];

  if (options.valRatio !== undefined) {
    if (allVideoKeys.length < 2) {
      throw new Error("按视频切分验证集至少需要 2 个不同视频（videoKey）");
    }
    const shuffledKeys = shuffleInPlace([...allVideoKeys], rng);
    const valVideoCount = Math.min(allVideoKeys.length - 1, Math.max(1, Math.round(allVideoKeys.length * options.valRatio)));
    const valKeySet = new Set(shuffledKeys.slice(0, valVideoCount));
    train = records.filter((r) => !valKeySet.has(r.videoKey));
    val = records.filter((r) => valKeySet.has(r.videoKey));
  } else {
    train = [...records];
    val = [];
  }

  if (options.shuffle) {
    shuffleInPlace(train, rng);
    if (val.length > 0) shuffleInPlace(val, rng);
  }

  const sourceRunSet = new Set<number>();
  const cotRunSet = new Set<number>();
  const profileDistribution = Object.fromEntries(
    SOURCE_PROFILES.map((p) => [p, 0]),
  ) as Record<SourceProfile, number>;
  const turnNoDistribution: Record<number, number> = {};
  const tierDistribution: Record<ThinkTier, number> = { short: 0, medium: 0, long: 0 };
  const materialSet = new Set<number>();

  for (const rec of records) {
    sourceRunSet.add(rec.sourceRunId);
    cotRunSet.add(rec.cotRunId);
    profileDistribution[rec.sourceProfile]++;
    turnNoDistribution[rec.turnNo] = (turnNoDistribution[rec.turnNo] ?? 0) + 1;
    tierDistribution[rec.lengthTier]++;
    materialSet.add(rec.materialId);
  }

  return {
    train,
    val,
    skippedMissingTurns,
    skippedDialogues,
    skippedTierDialogues,
    skippedIncompleteDialogues,
    includedSourceRunIds: [...sourceRunSet].sort((a, b) => a - b),
    includedCotRunIds: [...cotRunSet].sort((a, b) => a - b),
    profileDistribution,
    turnNoDistribution,
    tierDistribution,
    materialCount: materialSet.size,
    trainVideoCount: new Set(train.map((r) => r.videoKey)).size,
    valVideoCount: new Set(val.map((r) => r.videoKey)).size,
    expandTurns,
    format,
    toolThoughtPolicy: TOOL_THOUGHT_POLICY,
    omittedNativeToolThoughts,
    replacementToolThoughts: 0,
    trainingProjectionVersion: COT_TRAINING_PROJECTION_VERSION,
  };
}

interface ParsedChecksJson {
  finalMetrics?: RuleCheckMetrics | null;
  llmReview?: { decision?: string; issues?: string[]; feedback?: string } | null;
  attempts?: Array<{
    attemptNo: number;
    rulePassed: boolean;
    ruleIssues: string[];
    llmDecision: string | null;
    llmIssues: string[];
    feedback: string;
  }>;
}

function safeParseChecks(raw: string | null): ParsedChecksJson {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as ParsedChecksJson;
  } catch {
    return {};
  }
}

export function computeStatsFromTraces(records: TraceWithContext[]): CotBatchStats {
  const inputs: TraceStatInput[] = records.map((item) => {
    const parsed = safeParseChecks(item.trace.checks_json);
    return {
      status: item.trace.status,
      decision: item.trace.decision,
      lengthTier: item.trace.length_tier,
      reasoning: item.trace.reasoning,
      metrics: parsed.finalMetrics ?? null,
      rewriteCount: item.trace.rewrite_count,
    };
  });
  return computeBatchStats(inputs);
}

function asBlockquote(text: string): string {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");
}

/**
 * Formats a human-readable Markdown pilot review sheet displaying batch health metrics,
 * opening-prefix diversity diagnostics, all passed CoT traces side-by-side with golden answers,
 * and dropped/errored diagnostics for rapid Prompt/Skill iteration.
 */
export function formatReviewMarkdown(
  run: CotRunRecord,
  records: TraceWithContext[],
  stats = computeStatsFromTraces(records),
): string {
  const lines: string[] = [];
  lines.push(`# CoT 脱稿补写审阅稿（CoT Run #${run.id}）`);
  lines.push("");
  lines.push(`- **状态**：\`${run.status}\` | **Writer**：\`${run.writer_model}\` | **Judge**：\`${run.judge_model ?? "规则层 only"}\``);
  lines.push(`- **开始时间**：${run.started_at}${run.finished_at ? ` | **完成时间**：${run.finished_at}` : ""}`);
  lines.push(`- **通过率**：${stats.passed} / ${stats.total}（**${(stats.passRate * 100).toFixed(1)}%**），丢弃 ${stats.dropped}，错误 ${stats.errored}`);
  lines.push(`- **泄漏词命中样本数**：${stats.totalLeakHitTraces} | **平均重写次数**：${stats.avgRewrites}`);
  lines.push(`- **已通过 \`<think>\` 统计**：均值 ${stats.avgChars} 字 / P50 ${stats.p50Chars} 字 / P90 ${stats.p90Chars} 字 | 均长比 ${(stats.avgLengthRatio * 100).toFixed(1)}%`);
  lines.push(`- **起手多样性（前 8 字）**：${stats.openingDiversity.uniquePrefixCount} / ${stats.openingDiversity.evaluatedCount} 唯一（${(stats.openingDiversity.uniqueRatio * 100).toFixed(1)}%）| 前 2 字最高占比 **${(stats.openingDiversity.max2CharShare * 100).toFixed(1)}%**`);
  if (stats.openingDiversity.topRepeated2Char.length > 0) {
    const repeated2 = stats.openingDiversity.topRepeated2Char.map((r) => `\`${r.prefix}…\` ×${r.count}`).join("、");
    lines.push(`- **高频前 2 字起手**：${repeated2}`);
  }
  if (stats.openingDiversity.topRepeated.length > 0) {
    const repeated = stats.openingDiversity.topRepeated.map((r) => `\`${r.prefix}…\` ×${r.count}`).join("、");
    lines.push(`- **重复前 8 字起手提示**：${repeated}`);
  }
  lines.push("");

  lines.push("## 分档统计");
  lines.push("");
  lines.push("| 档位 | 总数 | 通过 | 平均字数 | P50 | P90 |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const tier of ["short", "medium", "long"] as const) {
    const t = stats.byTier[tier];
    lines.push(`| \`${tier}\` | ${t.total} | ${t.passed} | ${t.avgChars} | ${t.p50Chars} | ${t.p90Chars} |`);
  }
  lines.push("");

  const passed = records.filter((r) => r.trace.status === "completed" && r.trace.decision === "pass" && r.trace.reasoning);
  const failed = records.filter((r) => !(r.trace.status === "completed" && r.trace.decision === "pass" && r.trace.reasoning));

  lines.push(`## 已通过样本（${passed.length} 条）`);
  lines.push("");

  for (let i = 0; i < passed.length; i++) {
    const item = passed[i];
    const checks = safeParseChecks(item.trace.checks_json);
    const metrics = checks.finalMetrics;
    const thinkChars = metrics?.charCount ?? countContentChars(item.trace.reasoning ?? "");
    const ansChars = metrics?.answerCharCount ?? countContentChars(item.answer);
    const ratioPct = ((thinkChars / Math.max(1, ansChars)) * 100).toFixed(0);
    const maxRun = metrics ? `${metrics.maxVerbatimRun}字` : "-";

    lines.push(`### #${i + 1} · result=${item.trace.result_id} · turn=${item.trace.turn_no}/${item.turnCount} · \`${item.sourceProfile}\` · \`${item.trace.length_tier}\` · ${item.videoKey}`);
    lines.push("");
    lines.push(`> 指标：\`<think>\` ${thinkChars} 字 / 正文 ${ansChars} 字（${ratioPct}%）· 最长照抄 ${maxRun} · 重写 ${item.trace.rewrite_count} 次`);
    lines.push("");

    if (item.history.length > 0) {
      lines.push("<details>");
      lines.push(`<summary>前序对话历史（${item.history.length / 2} 轮，推理与训练中均不含前轮思考）</summary>`);
      lines.push("");
      for (const h of item.history) {
        lines.push(`**${h.role === "user" ? "问" : "答"}**：${h.content.replace(/\r?\n/g, " ")}`);
        lines.push("");
      }
      lines.push("</details>");
      lines.push("");
    }

    lines.push(`**提问（Turn ${item.trace.turn_no}）**：${item.question}`);
    lines.push("");
    if (item.toolSteps && item.toolSteps.length > 0) {
      lines.push("<details>");
      lines.push(`<summary>检索工具调用轨迹（${item.toolSteps.length} 步）</summary>`);
      lines.push("");
      for (const step of item.toolSteps) {
        lines.push(`- **Step ${step.stepNo}** \`${step.toolName}(${JSON.stringify(step.arguments)})\``);
        if (step.preCallThought) {
          lines.push(`  - 调用前思考：${step.preCallThought.replace(/\r?\n/g, " ")}`);
        }
        const preview = step.toolOutput.length > 300 ? `${step.toolOutput.slice(0, 300)}...` : step.toolOutput;
        lines.push(`  - 返回摘要：${preview.replace(/\r?\n/g, " ")}`);
      }
      lines.push("");
      lines.push("</details>");
      lines.push("");
    }
    lines.push("**补写 `<think>`**：");
    lines.push("");
    lines.push(asBlockquote(item.trace.reasoning ?? ""));
    lines.push("");
    lines.push("**金标回答**：");
    lines.push("");
    lines.push(item.answer.trim());
    lines.push("");
    lines.push("---");
    lines.push("");
  }

  if (failed.length > 0) {
    lines.push(`## 未通过 / 异常样本（${failed.length} 条）`);
    lines.push("");
    for (const item of failed) {
      const checks = safeParseChecks(item.trace.checks_json);
      const lastAttempt = checks.attempts?.[checks.attempts.length - 1];
      const reason = item.trace.error
        ?? (lastAttempt?.ruleIssues?.length
          ? `规则拦截：${lastAttempt.ruleIssues.join("；")}`
          : lastAttempt?.llmIssues?.length
            ? `质检拦截（${lastAttempt.llmDecision}）：${lastAttempt.llmIssues.join("；")}`
            : "未通过质检");
      lines.push(`- **result=${item.trace.result_id} turn=${item.trace.turn_no} (\`${item.trace.length_tier}\`, ${item.videoKey})** · 状态 \`${item.trace.status}/${item.trace.decision ?? "-"}\` · 重写 ${item.trace.rewrite_count} 次 · 原因：${reason}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function buildCotExportManifest(input: {
  dbPath: string;
  outPath: string;
  trainJsonl: string;
  valOutPath?: string;
  valJsonl?: string;
  cotRunId?: number;
  combo?: string;
  hasSystemPrompt: boolean;
  shuffled: boolean;
  seed?: number;
  result: CotExportResult;
}): Record<string, unknown> {
  return {
    exportedAt: new Date().toISOString(),
    db: input.dbPath,
    cotRunId: input.cotRunId ?? (input.combo === undefined ? "latest-any" : "latest-combo"),
    ...(input.combo !== undefined ? { combo: input.combo } : {}),
    format: input.result.format,
    expandTurns: input.result.expandTurns,
    toolThoughtPolicy: input.result.toolThoughtPolicy,
    omittedNativeToolThoughts: input.result.omittedNativeToolThoughts,
    replacementToolThoughts: input.result.replacementToolThoughts,
    trainingProjectionVersion: input.result.trainingProjectionVersion,
    recommendedMsSwiftArgs: input.result.format === "inline"
      ? [
          "--model_type",
          "qwen3_5",
          "--template",
          "qwen3_8",
          "--use_chat_template",
          "true",
          "--enable_thinking",
          "true",
          "--loss_scale",
          input.result.expandTurns ? "last_round" : "default",
        ]
      : [],
    ...(input.result.format !== "inline"
      ? {
          msSwiftWarning:
            "ms-swift 4.6.0 会静默丢弃 reasoning_content 字段并编码为空思考块；用于 ms-swift 训练请改用 --format inline（reasoning_content 仅适用于直调 HF apply_chat_template）",
        }
      : {}),
    includedSourceRunIds: input.result.includedSourceRunIds,
    includedCotRunIds: input.result.includedCotRunIds,
    profileDistribution: input.result.profileDistribution,
    turnNoDistribution: input.result.turnNoDistribution,
    tierDistribution: input.result.tierDistribution,
    skippedMissingTurns: input.result.skippedMissingTurns,
    skippedDialogues: input.result.skippedDialogues,
    skippedTierDialogues: input.result.skippedTierDialogues,
    skippedIncompleteDialogues: input.result.skippedIncompleteDialogues,
    materialCount: input.result.materialCount,
    trainVideoCount: input.result.trainVideoCount,
    valVideoCount: input.result.valVideoCount,
    trainSamples: input.result.train.length,
    valSamples: input.result.val.length,
    hasSystemPrompt: input.hasSystemPrompt,
    shuffled: input.shuffled,
    ...(input.seed !== undefined ? { seed: input.seed } : {}),
    out: input.outPath,
    outSha256: sha256Hex(input.trainJsonl),
    ...(input.valOutPath && input.valJsonl !== undefined
      ? { valOut: input.valOutPath, valSha256: sha256Hex(input.valJsonl) }
      : {}),
  };
}
