import { sha256Hex } from "../shared/utils.js";
import { existsSync } from "node:fs";
import { protectedDatabaseFiles, resolveAndValidateOutputPlan } from "../shared/output-plan.js";
import { publishOutputFiles } from "../shared/output-publication.js";
import { resolve } from "node:path";
import type { RoleSpec } from "../shared/prompt-loader.js";
import type { PiClient } from "../engine/index.js";
import { rethrowIfAborted, throwIfAborted } from "../shared/cancellation.js";
import { runConcurrentPool } from "../shared/concurrency.js";
import { DEFAULT_DPO_DB } from "../shared/paths.js";
import { publicErrorMessage } from "../shared/public-error.js";
import { resolveCallRetry, runWithRetry } from "../shared/retry.js";
import { nonEmpty, validateConcurrency } from "../shared/schema.js";
import { createDpoJudgeClient, loadDpoJudgeAssets, type DpoJudgeAssets } from "./assets.js";
import { buildDpoExportDataset, formatDpoJsonl, formatDpoReviewMarkdown } from "./export.js";
import { checkQuestions } from "./questions.js";
import { dpoPairwiseRole, dpoScreenRole } from "./roles.js";
import { decidePair, selectPairCandidates, type Screening, type ScreenedCandidate } from "./pairing.js";
import { evaluateDpoSampleRules, type DpoRuleConfig } from "./rules.js";
import {
  createOpenAiDpoSampler,
  resolveDpoSamplerEndpoint,
  type DpoChatMessage,
  type DpoSampler,
} from "./sampler.js";
import {
  DpoStore,
  type DpoPromptRecord,
  type JudgeSample,
  type DpoStatusSummary,
} from "./store/index.js";

export interface DpoStatusResult {
  readonly exists: boolean;
  readonly dbPath: string;
  readonly summary?: DpoStatusSummary;
}

export function getDpoStatus(options: { dbPath?: string } = {}): DpoStatusResult {
  const dbPath = resolve(options.dbPath ?? DEFAULT_DPO_DB);
  if (!existsSync(dbPath)) {
    return { exists: false, dbPath };
  }
  const store = new DpoStore(dbPath, {readOnly:true});
  try {
    return { exists: true, dbPath, summary: store.getStatusSummary() };
  } finally {
    store.close();
  }
}

export interface DpoSampleWorkflowOptions {
  readonly dbPath?: string;
  readonly sampleRunId?: number;
  readonly candidateName?: string;
  readonly modelId?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly systemPrompt?: string;
  readonly profile?: string;
  readonly limit?: number;
  readonly samplesPerPrompt?: number;
  readonly temperature?: number;
  readonly topP?: number;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
  readonly minIntervalMs?: number;
  readonly concurrency?: number;
  readonly callMaxAttempts?: number;
  readonly callRetryDelayMs?: number;
  readonly ruleConfig?: Partial<DpoRuleConfig>;
  /** Optional custom sampler for tests or custom transports. */
  readonly sampler?: DpoSampler;
  readonly questionClient?: PiClient;
  readonly signal?: AbortSignal;
  readonly onProgress?: (message: string) => void;
}

export interface DpoSampleWorkflowResult {
  readonly dbPath: string;
  readonly sampleRunId: number;
  readonly candidateName: string;
  readonly modelId: string;
  readonly promptsProcessed: number;
  readonly droppedQuestions: number;
  readonly attemptedSamples: number;
  readonly okSamples: number;
  readonly brokenSamples: number;
  readonly errorSamples: number;
  readonly skippedExisting: number;
}

export async function runDpoSampleWorkflow(
  options: DpoSampleWorkflowOptions = {},
): Promise<DpoSampleWorkflowResult> {
  const dbPath = resolve(options.dbPath ?? DEFAULT_DPO_DB);
  const samplesPerPrompt = options.samplesPerPrompt ?? 4;
  if (!Number.isSafeInteger(samplesPerPrompt) || samplesPerPrompt < 2 || samplesPerPrompt > 16) {
    throw new Error("--n / samplesPerPrompt 必须是 2–16 之间的整数");
  }
  const concurrency = validateConcurrency(options.concurrency ?? 4);
  const retry = resolveCallRetry(options);

  const store = new DpoStore(dbPath);
  let sampleRunId = options.sampleRunId;
  let runStarted = false;

  try {
    const existing = sampleRunId === undefined ? null : store.getSampleRun(sampleRunId);
    if (sampleRunId !== undefined && !existing) throw new Error(`未找到 sample_run_id=${sampleRunId}`);
    const modelId = existing?.modelId ?? nonEmpty(
      options.modelId ?? process.env.DPO_CANDIDATE_MODEL ?? process.env.CANDIDATE_LLM_MODEL ?? process.env.LLM_MODEL,
      "基准采样模型 (--model)",
    );
    const endpoint = options.sampler
      ? { baseUrl: options.baseUrl ?? "custom://sampler", apiKey: "" }
      : resolveDpoSamplerEndpoint({ baseUrl: options.baseUrl ?? existing?.endpoint, apiKey: options.apiKey });
    const sampler = options.sampler ?? createOpenAiDpoSampler({
      ...endpoint, modelId, timeoutMs: options.timeoutMs, minIntervalMs: options.minIntervalMs,
    });
    // A resume uses the stored generation settings, including null topP and systemPrompt.
    const config = existing ?? {
      candidateName: (options.candidateName ?? modelId).trim(),
      modelId,
      endpoint: endpoint.baseUrl,
      systemPrompt: options.systemPrompt?.trim() || null,
      temperature: options.temperature ?? 0.9,
      topP: options.topP ?? 0.95,
      maxTokens: options.maxTokens ?? 4096,
      samplesPerPrompt,
    };
    sampleRunId = existing?.id ?? store.createSampleRun(config);
    if (existing) store.resumeSampleRun(sampleRunId);
    runStarted = true;
    const selected = store.listPrompts({ profile: options.profile, limit: options.limit });
    const { prompts, dropped } = await checkQuestions(store, selected, options);
    const { candidateName, systemPrompt, temperature, topP, maxTokens } = config;
    const doneKeys = existing && store.completedSampleKeys(existing.id);

    const tasks: Array<{ prompt: DpoPromptRecord; sampleIndex: number }> = [];
    let skippedExisting = 0;
    for (const prompt of prompts) {
      for (let i = 0; i < config.samplesPerPrompt; i++) {
        if (doneKeys?.has(`${prompt.id}:${i}`)) {
          skippedExisting++;
        } else {
          tasks.push({ prompt, sampleIndex: i });
        }
      }
    }

    let okSamples = 0;
    let brokenSamples = 0;
    let errorSamples = 0;
    let completed = 0;

    await runConcurrentPool(
      tasks,
      concurrency,
      async (task) => {
        throwIfAborted(options.signal);
        const messages: DpoChatMessage[] = [];
        if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
        for (const h of task.prompt.history) {
          messages.push({ role: h.role, content: h.content });
        }
        messages.push({ role: "user", content: task.prompt.question });

        const save = (rawContent: string, separateReasoning?: string | null, error?: string) => {
          const { split, rules } = evaluateDpoSampleRules({
            rawContent, separateReasoning, sourceProfile: task.prompt.sourceProfile, config: options.ruleConfig,
          });
          const status = error !== undefined ? "error" : rules.broken ? "broken" : "ok";
          store.upsertSample({
            sampleRunId: sampleRunId!,
            promptId: task.prompt.id,
            sampleIndex: task.sampleIndex,
            status,
            rawText: rawContent,
            inlineText: split.inlineText,
            thinkingText: split.thinking,
            answerText: split.answer,
            rules,
            error,
          });
          if (status === "ok") okSamples++;
          else if (status === "broken") brokenSamples++;
          else errorSamples++;
        };
        try {
          const response = await runWithRetry({
            usageRef: [sampleRunId!, task.prompt.id, task.sampleIndex],
            ...retry,
            signal: options.signal,
            run: () =>
              sampler({
                messages,
                temperature,
                topP: topP ?? undefined,
                maxTokens,
                signal: options.signal,
              }),
          });

          save(response.rawContent, response.separateReasoning);
        } catch (err) {
          rethrowIfAborted(err, options.signal);
          save("", undefined, publicErrorMessage(err));
        }

        completed++;
        if (options.onProgress && (completed % 10 === 0 || completed === tasks.length)) {
          options.onProgress(
            `[sample #${sampleRunId}] ${completed}/${tasks.length}（ok=${okSamples}, broken=${brokenSamples}, err=${errorSamples}）`,
          );
        }
      },
      { signal: options.signal },
    );

    store.finishSampleRun(sampleRunId, "completed", null);

    return {
      dbPath,
      sampleRunId,
      candidateName,
      modelId,
      promptsProcessed: prompts.length,
      droppedQuestions: dropped.length,
      attemptedSamples: tasks.length,
      okSamples,
      brokenSamples,
      errorSamples,
      skippedExisting,
    };
  } catch (err) {
    if (sampleRunId !== undefined && runStarted) {
      const status = options.signal?.aborted ? "interrupted" : "error";
      store.finishSampleRun(sampleRunId, status, publicErrorMessage(err));
    }
    throw err;
  } finally {
    store.close();
  }
}

export interface DpoJudgeWorkflowOptions {
  readonly dbPath?: string;
  readonly sampleRunId?: number;
  readonly judgeRunId?: number;
  readonly reusePairs?: boolean;
  readonly profile?: string;
  readonly limit?: number;
  readonly minChosenScore?: number;
  readonly minScoreGap?: number;
  readonly allowSlightWin?: boolean;
  readonly judgeModel?: string;
  readonly judgeBaseUrl?: string;
  readonly judgeApiKey?: string;
  readonly judgeThinkingLevel?: string;
  readonly promptsDir?: string;
  readonly skillsDir?: string;
  readonly screenSkillPath?: string;
  readonly pairwiseSkillPath?: string;
  readonly concurrency?: number;
  readonly callMaxAttempts?: number;
  readonly callRetryDelayMs?: number;
  /** Optional custom PiClient and assets for unit tests. */
  readonly judgeClient?: PiClient;
  readonly assets?: DpoJudgeAssets;
  readonly signal?: AbortSignal;
  readonly onProgress?: (message: string) => void;
}

export interface DpoJudgeWorkflowResult {
  readonly dbPath: string;
  readonly sampleRunId: number;
  readonly judgeRunId: number;
  readonly judgeModel: string;
  readonly promptsEvaluated: number;
  readonly screenedSamples: number;
  readonly acceptedPairs: number;
  readonly rejectedPairs: number;
  readonly skippedPrompts: number;
}

export async function runDpoJudgeWorkflow(
  options: DpoJudgeWorkflowOptions = {},
): Promise<DpoJudgeWorkflowResult> {
  const dbPath = resolve(options.dbPath ?? DEFAULT_DPO_DB);
  const minChosenScore = options.minChosenScore ?? 70;
  const minScoreGap = options.minScoreGap ?? 15;
  const allowSlightWin = Boolean(options.allowSlightWin);
  const concurrency = validateConcurrency(options.concurrency ?? 4);
  const retry = resolveCallRetry(options);

  const assets =
    options.assets ??
    (await loadDpoJudgeAssets({
      promptsDir: options.promptsDir,
      skillsDir: options.skillsDir,
      screenSkillPath: options.screenSkillPath,
      pairwiseSkillPath: options.pairwiseSkillPath,
    }));

  if (options.reusePairs && options.judgeRunId === undefined) throw new Error("--reuse-pairs 需要指定 --judge-run");
  let identity: unknown = ["custom",options.judgeModel,options.judgeThinkingLevel];
  let judgeClient: PiClient;
  let judgeModel: string;
  if (options.judgeClient) {
    judgeClient = options.judgeClient;
    judgeModel = options.judgeModel ?? "custom-judge";
  } else {
    const created = createDpoJudgeClient({
      baseUrl: options.judgeBaseUrl,
      apiKey: options.judgeApiKey,
      model: options.judgeModel,
      thinkingLevel: options.judgeThinkingLevel,
    });
    judgeClient = created.client;
    judgeModel = created.modelId;
    const { endpoint, thinkingLevel, maxTokens, maxContinuations } = created.config;
    identity = [endpoint.baseUrl, judgeModel, thinkingLevel, maxTokens, maxContinuations];
  }

  const contract = sha256Hex(JSON.stringify([identity, assets.prompts, assets.skills.screen.body,
    assets.skills.pairwise.body, minChosenScore, minScoreGap, allowSlightWin]));
  const store = new DpoStore(dbPath);
  let judgeRunId = options.judgeRunId;
  let runStarted = false;

  try {
    const existing = judgeRunId === undefined ? null : store.getJudgeRun(judgeRunId);
    if (judgeRunId !== undefined && !existing) throw new Error(`未找到 judge_run_id=${judgeRunId}`);
    const sampleRunId = existing?.sampleRunId ?? options.sampleRunId ?? store.getLatestSampleRun()?.id;
    if (sampleRunId === undefined) throw new Error("尚无采样运行记录，请先执行 npm run dpo -- weimingzi sample");
    if (!store.getSampleRun(sampleRunId)) throw new Error(`未找到 sample_run_id=${sampleRunId}`);

    const allSamples = store.listJudgeSamples(sampleRunId);
    const sampled = new Set(allSamples.map(row => row.promptId));
    const prompts = store.listPrompts({ profile: options.profile, limit: options.limit })
      .filter(p => sampled.has(p.id));
    // Resume only a matching screening snapshot. A changed threshold also invalidates eligibility.
    const screeningKey = sha256Hex(JSON.stringify([
      identity, assets.prompts.screen, assets.skills.screen.body, minChosenScore,
      prompts.map(p => sha256Hex(JSON.stringify(p))),
      allSamples.map(s => sha256Hex(JSON.stringify([s.id, s.promptId, s.status, s.answerText, s.rules]))),
    ]));
    const judgePrompts = { screen: assets.prompts.screen, pairwise: assets.prompts.pairwise };
    const skills = [assets.skills.screen, assets.skills.pairwise].map(({ name, sha256 }) => ({ name, sha256 }));
    const policy = { minScoreGap, allowSlightWin };
    const pairwiseBodyHash = sha256Hex(assets.skills.pairwise.body);
    const config = { minChosenScore, ...policy, screeningKey, pairwiseBodyHash };
    if (existing) {
      const restart = `请用 --sample-run ${sampleRunId} 新建裁判批次，去掉 --judge-run 和 --reuse-pairs`;
      let saved;
      try {
        saved = JSON.parse(existing.configJson);
      } catch {
        throw new Error(`无法核对裁判配置，${restart} [screening_mismatch]`);
      }
      if ((options.sampleRunId ?? sampleRunId) !== sampleRunId || existing.judgeModel !== judgeModel ||
          saved?.screeningKey !== screeningKey) {
        throw new Error(`筛选条件或输入不匹配，${restart} [screening_mismatch]`);
      }
      // Older runs stored both prompts and ordered Skill digests, but no separate pairwise body hash.
      if (existing.promptsJson !== JSON.stringify(judgePrompts) || existing.skillsJson !== JSON.stringify(skills) ||
          (saved.pairwiseBodyHash !== undefined && saved.pairwiseBodyHash !== pairwiseBodyHash)) {
        throw new Error(`裁判提示词或 Skill 不匹配，${restart} [judge_assets_mismatch]`);
      }
      judgeRunId = existing.id;
      const requirePairPolicy = saved.requirePairPolicy === true ||
        saved.minScoreGap !== minScoreGap || saved.allowSlightWin !== allowSlightWin;
      store.resumeJudgeRun(judgeRunId, { ...saved, ...config, requirePairPolicy });
    } else {
      judgeRunId = store.createJudgeRun({
        sampleRunId,
        judgeModel,
        config: { ...config, requirePairPolicy: true },
        prompts: judgePrompts,
        skills,
      });
    }
    runStarted = true;

    const judge = <I, O>(role: RoleSpec<I, O>, systemPrompt: string, input: I, refs: number[]) =>
      runWithRetry({
        ...retry,
        usageRef: [judgeRunId!, ...refs],
        signal: options.signal,
        run: async () => {
          const { text } = await judgeClient.execute({
            roleId: role.id, systemPrompt, input: role.toPayload(input), signal: options.signal,
          });
          return { value: role.parse(text, input), raw: text };
        },
      });

    const samplesByPrompt = new Map<number, JudgeSample[]>();
    for (const s of allSamples) {
      if (s.status !== "ok") continue;
      const list = samplesByPrompt.get(s.promptId);
      if (list) list.push(s);
      else samplesByPrompt.set(s.promptId, [s]);
    }

    const screenings = new Map<number, Screening>();
    if (existing) {
      for (const sc of store.listScreeningsForRun(judgeRunId)) screenings.set(sc.sampleId, sc);
    }

    // Stage 1: Single-sample outcome screening (answerText ONLY, never `<think>`).
    const toScreen: Array<{ prompt: DpoPromptRecord; sample: JudgeSample }> = [];
    for (const prompt of prompts) {
      const samples = samplesByPrompt.get(prompt.id) ?? [];
      if (samples.length < 2) continue;
      for (const sample of samples) {
        if (!screenings.has(sample.id)) {
          toScreen.push({ prompt, sample });
        }
      }
    }

    let screenedCount = 0;
    await runConcurrentPool(
      toScreen,
      concurrency,
      async ({ prompt, sample }) => {
        throwIfAborted(options.signal);
        const { value: screen, raw } = await judge(dpoScreenRole, assets.prompts.screen, {
          ...prompt,
          candidateAnswer: sample.answerText,
          ruleIssues: sample.rules.ruleIssues,
          skill: assets.skills.screen.body,
        }, [prompt.id, sample.id]);

        const eligibleChosen =
          sample.rules.eligibleChosenByRules &&
          !screen.hedging &&
          screen.aiTone <= 1 &&
          screen.stanceOk &&
          !screen.hallucinated &&
          screen.score >= minChosenScore;

        store.upsertScreening({
          judgeRunId: judgeRunId!,
          sampleId: sample.id,
          promptId: prompt.id,
          ...screen,
          eligibleChosen,
          rawOutput: raw,
        });
        screenings.set(sample.id, { ...screen, eligibleChosen });
        screenedCount++;
        if (options.onProgress && (screenedCount % 10 === 0 || screenedCount === toScreen.length)) {
          options.onProgress(`[screen #${judgeRunId}] ${screenedCount}/${toScreen.length}`);
        }
      },
      { signal: options.signal },
    );

    const previous = options.reusePairs ? store.completedPairs(judgeRunId) : undefined;
    // Stage 2: Position-swapped Pairwise verification on stripped final answers.
    let acceptedPairs = 0;
    let rejectedPairs = 0;
    let skippedPrompts = 0;
    let promptsEvaluated = 0;

    await runConcurrentPool(
      prompts,
      concurrency,
      async (prompt) => {
        throwIfAborted(options.signal);
        const samples = samplesByPrompt.get(prompt.id) ?? [];
        const screened: ScreenedCandidate[] = [];
        for (const s of samples) {
          const sc = screenings.get(s.id);
          if (sc) screened.push({ sample: s, screen: sc });
        }

        if (screened.length < 2) {
          skippedPrompts++;
          return;
        }

        promptsEvaluated++;
        const selected = selectPairCandidates(screened, minScoreGap);
        if (!selected) {
          store.upsertPair({
            judgeRunId: judgeRunId!,
            promptId: prompt.id,
            chosenSampleId: null,
            rejectedSampleId: null,
            forwardWinner: null,
            reverseWinner: null,
            consistent: false,
            margin: "skipped",
            decision: "reject",
            reason: "未找到同时满足准入条件且具明显区分度的候选对（全不达标或无显著差异）",
            rawJson: JSON.stringify({ policy }),
          });
          skippedPrompts++;
          rejectedPairs++;
          return;
        }

        const { hi, lo } = selected;
        const inputHash = sha256Hex(JSON.stringify([contract, prompt, hi.sample.id, hi.sample.answerText,
          lo.sample.id, lo.sample.answerText, lo.screen.eligibleChosen]));
        const prior = previous?.get(prompt.id);
        if (prior?.hash === inputHash) {
          if (prior.decision === "accept") acceptedPairs++;
          else rejectedPairs++;
          return;
        }
        const judgeOrder = async (a: ScreenedCandidate, b: ScreenedCandidate) => {
          const result = await judge(dpoPairwiseRole, assets.prompts.pairwise, {
            ...prompt,
            answerA: a.sample.answerText,
            answerB: b.sample.answerText,
            skill: assets.skills.pairwise.body,
          }, [prompt.id, a.sample.id, b.sample.id]);
          return result.value;
        };
        const pair = [judgeOrder(hi, lo), judgeOrder(lo, hi)] as const;
        const [fwd, rev] = await Promise.all(pair).catch(async error => {
          await Promise.allSettled(pair);
          throw error;
        });
        const verdict = decidePair(hi, lo, fwd, rev, allowSlightWin);
        store.upsertPair({
          judgeRunId: judgeRunId!,
          promptId: prompt.id,
          ...verdict,
          forwardWinner: fwd.winner,
          reverseWinner: rev.winner,
          reason: `正序: ${fwd.reason} | 反序: ${rev.reason}`,
          rawJson: JSON.stringify({ forward: fwd, reverse: rev, inputHash, policy }),
        });

        if (verdict.decision === "accept") acceptedPairs++;
        else rejectedPairs++;
      },
      { signal: options.signal },
    );

    store.finishJudgeRun(judgeRunId, "completed", null);

    return {
      dbPath,
      sampleRunId,
      judgeRunId,
      judgeModel,
      promptsEvaluated,
      screenedSamples: screenedCount,
      acceptedPairs,
      rejectedPairs,
      skippedPrompts,
    };
  } catch (err) {
    if (judgeRunId !== undefined && runStarted) {
      const status = options.signal?.aborted ? "interrupted" : "error";
      store.finishJudgeRun(judgeRunId, status, publicErrorMessage(err));
    }
    throw err;
  } finally {
    store.close();
  }
}

function requireJudgeRunId(store: DpoStore, requested?: number): number {
  if (requested !== undefined) {
    if (!store.getJudgeRun(requested)) throw new Error(`Unknown judge_run_id=${requested}`);
    return requested;
  }
  const latest = store.getLatestJudgeRun();
  if (!latest) {
    throw new Error("尚无裁判运行记录，请先执行 npm run dpo -- weimingzi judge");
  }
  return latest.id;
}

export interface DpoReviewWorkflowResult {
  readonly dbPath: string;
  readonly judgeRunId: number;
  readonly outPath: string;
  readonly pairCount: number;
}

export async function runDpoReviewWorkflow(options: {
  dbPath?: string;
  judgeRunId?: number;
  profile?: string;
  limit?: number;
  seed?: number;
  outPath: string;
}): Promise<DpoReviewWorkflowResult> {
  const dbPath = resolve(options.dbPath ?? DEFAULT_DPO_DB);
  const outPath = resolve(options.outPath);
  const store = new DpoStore(dbPath);
  try {
    const judgeRunId = requireJudgeRunId(store, options.judgeRunId);
    const bundles = store.listAcceptedPairBundles(judgeRunId, {
      profile: options.profile,
      limit: options.limit ?? 30,
    });
    const markdown = formatDpoReviewMarkdown(bundles, { judgeRunId, seed: options.seed ?? 42 });
    resolveAndValidateOutputPlan({ outPath }, protectedDatabaseFiles(dbPath));
    await publishOutputFiles({ files: [{ path: outPath, content: markdown }], manifest: { content: {} } });
    return { dbPath, judgeRunId, outPath, pairCount: bundles.length };
  } finally {
    store.close();
  }
}

export interface DpoExportWorkflowResult {
  readonly dbPath: string;
  readonly judgeRunId: number;
  readonly outPath: string;
  readonly valOutPath: string | null;
  readonly manifestPath: string;
  readonly trainCount: number;
  readonly valCount: number;
  readonly trainVideoCount: number;
  readonly valVideoCount: number;
  readonly profileDistribution: Record<string, number>;
}

export async function runDpoExportWorkflow(options: {
  dbPath?: string;
  judgeRunId?: number;
  profile?: string;
  systemPrompt?: string;
  shuffle?: boolean;
  seed?: number;
  valRatio?: number;
  outPath: string;
  valOutPath?: string;
}): Promise<DpoExportWorkflowResult> {
  const dbPath = resolve(options.dbPath ?? DEFAULT_DPO_DB);
  const outPath = resolve(options.outPath);
  const store = new DpoStore(dbPath);
  try {
    const judgeRunId = requireJudgeRunId(store, options.judgeRunId);
    const bundles = store.listAcceptedPairBundles(judgeRunId, { profile: options.profile });
    const dataset = buildDpoExportDataset(bundles, {
      systemPrompt: options.systemPrompt,
      shuffle: options.shuffle ?? true,
      seed: options.seed ?? 42,
      valRatio: options.valRatio,
    });

    let valOutPath: string | null = null;
    if (options.valRatio !== undefined) {
      valOutPath = resolve(
        options.valOutPath ??
          (outPath.endsWith(".jsonl")
            ? outPath.replace(/\.jsonl$/, ".val.jsonl")
            : `${outPath}.val.jsonl`),
      );
    }

    const manifestPath = `${outPath}.manifest.json`;
    const manifest = {
      judgeRunId,
      dbPath,
      outPath,
      valOutPath,
      trainCount: dataset.train.length,
      valCount: dataset.val.length,
      trainVideoCount: dataset.trainVideoCount,
      valVideoCount: dataset.valVideoCount,
      profileDistribution: dataset.profileDistribution,
    };
    resolveAndValidateOutputPlan(
      { outPath, valOutPath: valOutPath ?? undefined, manifestPath },
      protectedDatabaseFiles(dbPath),
    );
    const files = [{ path: outPath, content: formatDpoJsonl(dataset.train) }];
    if (valOutPath) files.push({ path: valOutPath, content: formatDpoJsonl(dataset.val) });
    await publishOutputFiles({ files, manifest: { path: manifestPath, content: manifest } });
    return { ...manifest, manifestPath };
  } finally {
    store.close();
  }
}
