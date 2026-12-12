import { sha256Hex } from "../shared/utils.js";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { PiClient } from "../engine/index.js";
import { rethrowIfAborted, throwIfAborted } from "../shared/cancellation.js";
import { runConcurrentPool } from "../shared/concurrency.js";
import { DEFAULT_DPO_DB } from "../shared/paths.js";
import { publicErrorMessage } from "../shared/public-error.js";
import {
  DEFAULT_CALL_MAX_ATTEMPTS,
  DEFAULT_CALL_RETRY_DELAY_MS,
  runWithRetry,
  validateCallMaxAttempts,
  validateCallRetryDelayMs,
} from "../shared/retry.js";
import { nonEmpty, validateConcurrency } from "../shared/schema.js";
import { createDpoJudgeClient, loadDpoJudgeAssets, type DpoJudgeAssets } from "./assets.js";
import { buildDpoExportDataset, formatDpoJsonl, formatDpoReviewMarkdown } from "./export.js";
import {
  dpoPairwiseRole,
  dpoScreenRole,
  parseDpoPairwiseDecision,
  parseDpoScreenDecision,
} from "./roles.js";
import { evaluateDpoSampleRules, type DpoRuleConfig } from "./rules.js";
import {
  createOpenAiDpoSampler,
  resolveDpoSamplerEndpoint,
  type DpoChatMessage,
  type DpoSampler,
} from "./sampler.js";
import {
  DpoStore,
  type DpoPairMargin,
  type DpoPromptRecord,
  type DpoSampleRecord,
  type DpoScreeningRecord,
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
  readonly signal?: AbortSignal;
  readonly onProgress?: (message: string) => void;
}

export interface DpoSampleWorkflowResult {
  readonly dbPath: string;
  readonly sampleRunId: number;
  readonly candidateName: string;
  readonly modelId: string;
  readonly promptsProcessed: number;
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
  const temperature = options.temperature ?? 0.9;
  const topP = options.topP ?? 0.95;
  const maxTokens = options.maxTokens ?? 4096;
  const concurrency = validateConcurrency(options.concurrency ?? 4);
  const callMaxAttempts = validateCallMaxAttempts(options.callMaxAttempts ?? DEFAULT_CALL_MAX_ATTEMPTS);
  const callRetryDelayMs = validateCallRetryDelayMs(options.callRetryDelayMs ?? DEFAULT_CALL_RETRY_DELAY_MS);

  const store = new DpoStore(dbPath);
  let sampleRunId = options.sampleRunId;
  let createdNewRun = false;

  try {
    let candidateName: string;
    let modelId: string;
    let endpointUrl: string;
    let systemPrompt: string | null;
    let effectiveN: number;
    let effectiveTemp: number;
    let effectiveTopP: number | undefined;
    let effectiveMaxTokens: number;
    let sampler: DpoSampler;

    if (sampleRunId !== undefined) {
      const existing = store.getSampleRun(sampleRunId);
      if (!existing) throw new Error(`未找到 sample_run_id=${sampleRunId}`);
      candidateName = existing.candidateName;
      modelId = existing.modelId;
      endpointUrl = existing.endpoint;
      systemPrompt = existing.systemPrompt;
      effectiveN = existing.samplesPerPrompt;
      effectiveTemp = existing.temperature;
      effectiveTopP = existing.topP ?? undefined;
      effectiveMaxTokens = existing.maxTokens;
      if (options.sampler) {
        sampler = options.sampler;
      } else {
        const resolved = resolveDpoSamplerEndpoint({ baseUrl: options.baseUrl ?? existing.endpoint, apiKey: options.apiKey });
        sampler = createOpenAiDpoSampler({
          baseUrl: resolved.baseUrl,
          apiKey: resolved.apiKey,
          modelId,
          timeoutMs: options.timeoutMs,
          minIntervalMs: options.minIntervalMs,
        });
      }
    } else {
      modelId = nonEmpty(
        options.modelId ?? process.env.DPO_CANDIDATE_MODEL ?? process.env.CANDIDATE_LLM_MODEL ?? process.env.LLM_MODEL,
        "基准采样模型 (--model)",
      );
      candidateName = (options.candidateName ?? modelId).trim();
      systemPrompt = options.systemPrompt?.trim() ? options.systemPrompt.trim() : null;
      effectiveN = samplesPerPrompt;
      effectiveTemp = temperature;
      effectiveTopP = topP;
      effectiveMaxTokens = maxTokens;

      if (options.sampler) {
        endpointUrl = options.baseUrl ?? "custom://sampler";
        sampler = options.sampler;
      } else {
        const resolved = resolveDpoSamplerEndpoint({ baseUrl: options.baseUrl, apiKey: options.apiKey });
        endpointUrl = resolved.baseUrl;
        sampler = createOpenAiDpoSampler({
          baseUrl: resolved.baseUrl,
          apiKey: resolved.apiKey,
          modelId,
          timeoutMs: options.timeoutMs,
          minIntervalMs: options.minIntervalMs,
        });
      }

      sampleRunId = store.createSampleRun({
        candidateName,
        modelId,
        endpoint: endpointUrl,
        systemPrompt,
        temperature: effectiveTemp,
        topP: effectiveTopP ?? null,
        maxTokens: effectiveMaxTokens,
        samplesPerPrompt: effectiveN,
      });
      createdNewRun = true;
    }

    const prompts = store.listPrompts({ profile: options.profile, limit: options.limit });
    const existingSamples = store.listSamplesForRun(sampleRunId);
    const doneKeys = new Set(
      existingSamples
        .filter((s) => s.status === "ok" || s.status === "broken")
        .map((s) => `${s.promptId}:${s.sampleIndex}`),
    );

    const tasks: Array<{ prompt: DpoPromptRecord; sampleIndex: number }> = [];
    let skippedExisting = 0;
    for (const prompt of prompts) {
      for (let i = 0; i < effectiveN; i++) {
        if (doneKeys.has(`${prompt.id}:${i}`)) {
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

        try {
          const response = await runWithRetry({
            usageRef: [sampleRunId!, task.prompt.id, task.sampleIndex],
            maxAttempts: callMaxAttempts,
            delayMs: callRetryDelayMs,
            signal: options.signal,
            run: () =>
              sampler({
                messages,
                temperature: effectiveTemp,
                topP: effectiveTopP,
                maxTokens: effectiveMaxTokens,
                signal: options.signal,
              }),
          });

          const { split, rules } = evaluateDpoSampleRules({
            rawContent: response.rawContent,
            separateReasoning: response.separateReasoning,
            sourceProfile: task.prompt.sourceProfile,
            config: options.ruleConfig,
          });
          const status = rules.broken ? "broken" : "ok";
          store.upsertSample({
            sampleRunId: sampleRunId!,
            promptId: task.prompt.id,
            sampleIndex: task.sampleIndex,
            status,
            rawText: response.rawContent,
            inlineText: split.inlineText,
            thinkingText: split.thinking,
            answerText: split.answer,
            rules,
          });
          if (status === "ok") okSamples++;
          else brokenSamples++;
        } catch (err) {
          rethrowIfAborted(err, options.signal);
          const msg = publicErrorMessage(err);
          const { rules } = evaluateDpoSampleRules({
            rawContent: "",
            sourceProfile: task.prompt.sourceProfile,
            config: options.ruleConfig,
          });
          store.upsertSample({
            sampleRunId: sampleRunId!,
            promptId: task.prompt.id,
            sampleIndex: task.sampleIndex,
            status: "error",
            rawText: "",
            inlineText: "",
            thinkingText: null,
            answerText: "",
            rules,
            error: msg,
          });
          errorSamples++;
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

    if (createdNewRun) {
      store.finishSampleRun(sampleRunId, "completed", null);
    }

    return {
      dbPath,
      sampleRunId,
      candidateName,
      modelId,
      promptsProcessed: prompts.length,
      attemptedSamples: tasks.length,
      okSamples,
      brokenSamples,
      errorSamples,
      skippedExisting,
    };
  } catch (err) {
    if (sampleRunId !== undefined && createdNewRun) {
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

interface ScreenedCandidate {
  readonly sample: DpoSampleRecord;
  readonly screen: DpoScreeningRecord;
}

function selectPairCandidates(
  candidates: readonly ScreenedCandidate[],
  minScoreGap: number,
): { hi: ScreenedCandidate; lo: ScreenedCandidate } | null {
  const chosenPool = candidates
    .filter((c) => c.screen.eligibleChosen)
    .sort((a, b) => b.screen.score - a.screen.score);
  if (chosenPool.length === 0) return null;

  const hi = chosenPool[0]!;
  const others = candidates.filter((c) => c.sample.id !== hi.sample.id);
  if (others.length === 0) return null;

  // Prefer clear bad samples (hedging / heavy AI tone / stance fail / hallucination / rule violation),
  // otherwise pick the lowest-scoring candidate that meets the score gap threshold.
  const badSamples = others
    .filter(
      (c) =>
        !c.screen.eligibleChosen ||
        c.screen.hedging ||
        c.screen.aiTone === 2 ||
        !c.screen.stanceOk ||
        c.screen.hallucinated,
    )
    .sort((a, b) => {
      const aPenalty = (a.screen.hedging ? 2 : 0) + (a.screen.aiTone === 2 ? 2 : 0) + (!a.screen.stanceOk ? 1 : 0);
      const bPenalty = (b.screen.hedging ? 2 : 0) + (b.screen.aiTone === 2 ? 2 : 0) + (!b.screen.stanceOk ? 1 : 0);
      if (bPenalty !== aPenalty) return bPenalty - aPenalty;
      return a.screen.score - b.screen.score;
    });

  if (badSamples.length > 0) {
    return { hi, lo: badSamples[0]! };
  }

  const lowest = [...others].sort((a, b) => a.screen.score - b.screen.score)[0]!;
  if (hi.screen.score - lowest.screen.score >= minScoreGap) {
    return { hi, lo: lowest };
  }
  return null;
}

export async function runDpoJudgeWorkflow(
  options: DpoJudgeWorkflowOptions = {},
): Promise<DpoJudgeWorkflowResult> {
  const dbPath = resolve(options.dbPath ?? DEFAULT_DPO_DB);
  const minChosenScore = options.minChosenScore ?? 70;
  const minScoreGap = options.minScoreGap ?? 15;
  const allowSlightWin = Boolean(options.allowSlightWin);
  const concurrency = validateConcurrency(options.concurrency ?? 4);
  const callMaxAttempts = validateCallMaxAttempts(options.callMaxAttempts ?? DEFAULT_CALL_MAX_ATTEMPTS);
  const callRetryDelayMs = validateCallRetryDelayMs(options.callRetryDelayMs ?? DEFAULT_CALL_RETRY_DELAY_MS);

  const assets =
    options.assets ??
    (await loadDpoJudgeAssets({
      promptsDir: options.promptsDir,
      skillsDir: options.skillsDir,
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
  let createdNewRun = false;

  try {
    const existing = judgeRunId === undefined ? null : store.getJudgeRun(judgeRunId);
    if (judgeRunId !== undefined && !existing) throw new Error(`未找到 judge_run_id=${judgeRunId}`);
    const sampleRunId = existing?.sampleRunId ?? options.sampleRunId ?? store.getLatestSampleRun()?.id;
    if (sampleRunId === undefined) throw new Error("尚无采样运行记录，请先执行 npm run dpo -- weimingzi sample");
    if (!store.getSampleRun(sampleRunId)) throw new Error(`未找到 sample_run_id=${sampleRunId}`);

    const prompts = store.listPrompts({ profile: options.profile, limit: options.limit });
    const allSamples = store.listSamplesForRun(sampleRunId);
    // Resume only a matching screening snapshot. A changed threshold also invalidates eligibility.
    const screeningKey = () => sha256Hex(JSON.stringify([
      identity, assets.prompts.screen, assets.skills.screen.body, minChosenScore,
      prompts.map(p => sha256Hex(JSON.stringify(p))),
      allSamples.map(s => sha256Hex(JSON.stringify([s.id, s.promptId, s.status, s.answerText, s.rules]))),
    ]));
    if (existing) {
      if (options.reusePairs && ((options.sampleRunId ?? sampleRunId) !== sampleRunId ||
          JSON.parse(existing.configJson).screeningKey !== screeningKey())) {
        throw new Error("筛选条件或输入不匹配，请新建 judge run [screening_mismatch]");
      }
      judgeRunId = existing.id;
      judgeModel = existing.judgeModel;
    } else {
      judgeRunId = store.createJudgeRun({
        sampleRunId,
        judgeModel,
        config: { minChosenScore, minScoreGap, allowSlightWin, screeningKey: screeningKey() },
        prompts: { screen: assets.prompts.screen, pairwise: assets.prompts.pairwise },
        skills: [
          { name: assets.skills.screen.name, sha256: assets.skills.screen.sha256 },
          { name: assets.skills.pairwise.name, sha256: assets.skills.pairwise.sha256 },
        ],
      });
      createdNewRun = true;
    }

    const samplesByPrompt = new Map<number, DpoSampleRecord[]>();
    for (const s of allSamples) {
      if (s.status !== "ok") continue;
      const list = samplesByPrompt.get(s.promptId);
      if (list) list.push(s);
      else samplesByPrompt.set(s.promptId, [s]);
    }

    const existingScreenings = new Map<number, DpoScreeningRecord>();
    for (const sc of store.listScreeningsForRun(judgeRunId)) {
      existingScreenings.set(sc.sampleId, sc);
    }

    // Stage 1: Single-sample outcome screening (answerText ONLY, never `<think>`).
    const toScreen: Array<{ prompt: DpoPromptRecord; sample: DpoSampleRecord }> = [];
    for (const prompt of prompts) {
      const samples = samplesByPrompt.get(prompt.id) ?? [];
      if (samples.length < 2) continue;
      for (const sample of samples) {
        if (!existingScreenings.has(sample.id)) {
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
        const callResult = await runWithRetry({
          usageRef: [judgeRunId!, prompt.id, sample.id],
          maxAttempts: callMaxAttempts,
          delayMs: callRetryDelayMs,
          signal: options.signal,
          run: async () => {
            const res = await judgeClient.execute({
              roleId: dpoScreenRole.id,
              systemPrompt: assets.prompts.screen,
              input: dpoScreenRole.toPayload({
                sourceProfile: prompt.sourceProfile,
                history: prompt.history,
                question: prompt.question,
                materialExcerpt: prompt.materialExcerpt,
                goldAnswer: prompt.goldAnswer,
                candidateAnswer: sample.answerText,
                ruleIssues: sample.rules.ruleIssues,
                skill: assets.skills.screen.body,
              }),
              signal: options.signal,
            });
            return { value: parseDpoScreenDecision(res.text), raw: res.text };
          },
        });

        const d = callResult.value;
        const eligibleChosen =
          sample.rules.eligibleChosenByRules &&
          !d.hedging &&
          d.aiTone <= 1 &&
          d.stanceOk &&
          !d.hallucinated &&
          d.score >= minChosenScore;

        store.upsertScreening({
          judgeRunId: judgeRunId!,
          sampleId: sample.id,
          promptId: prompt.id,
          hedging: d.hedging,
          aiTone: d.aiTone,
          stanceOk: d.stanceOk,
          hallucinated: d.hallucinated,
          score: d.score,
          eligibleChosen,
          reason: d.reason,
          rawOutput: callResult.raw,
        });
        screenedCount++;
        if (options.onProgress && (screenedCount % 10 === 0 || screenedCount === toScreen.length)) {
          options.onProgress(`[screen #${judgeRunId}] ${screenedCount}/${toScreen.length}`);
        }
      },
      { signal: options.signal },
    );

    // Reload screenings map for Stage 2.
    const screeningsBySample = new Map<number, DpoScreeningRecord>();
    for (const sc of store.listScreeningsForRun(judgeRunId)) {
      screeningsBySample.set(sc.sampleId, sc);
    }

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
          const sc = screeningsBySample.get(s.id);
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
            rawJson: "{}",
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
        const judgeOrder = (a: ScreenedCandidate, b: ScreenedCandidate) => runWithRetry({
          usageRef: [judgeRunId!, prompt.id, a.sample.id, b.sample.id],
          maxAttempts: callMaxAttempts,
          delayMs: callRetryDelayMs,
          signal: options.signal,
          run: async () => {
            const res = await judgeClient.execute({
              roleId: dpoPairwiseRole.id,
              systemPrompt: assets.prompts.pairwise,
              input: dpoPairwiseRole.toPayload({
                sourceProfile: prompt.sourceProfile,
                history: prompt.history,
                question: prompt.question,
                materialExcerpt: prompt.materialExcerpt,
                goldAnswer: prompt.goldAnswer,
                answerA: a.sample.answerText,
                answerB: b.sample.answerText,
                skill: assets.skills.pairwise.body,
              }),
              signal: options.signal,
            });
            return parseDpoPairwiseDecision(res.text);
          },
        });
        const pair = [judgeOrder(hi, lo), judgeOrder(lo, hi)] as const;
        const [fwd, rev] = await Promise.all(pair).catch(async error => {
          await Promise.allSettled(pair);
          throw error;
        });
        const hiWonBoth = fwd.winner === "A" && rev.winner === "B";
        const loWonBoth = fwd.winner === "B" && rev.winner === "A";
        const consistent = hiWonBoth || (loWonBoth && lo.screen.eligibleChosen);

        let chosenId: number | null = hi.sample.id;
        let rejectedId: number | null = lo.sample.id;
        let finalMargin: DpoPairMargin;
        let decision: "accept" | "reject";

        if (!consistent) {
          finalMargin = fwd.winner === "tie" && rev.winner === "tie" ? "tie" : "inconsistent";
          decision = "reject";
        } else {
          if (loWonBoth) {
            chosenId = lo.sample.id;
            rejectedId = hi.sample.id;
          }
          const bothClear = fwd.margin === "clear_win" && rev.margin === "clear_win";
          const anyClear = fwd.margin === "clear_win" || rev.margin === "clear_win";
          finalMargin = bothClear ? "clear_win" : "slight_win";
          decision = bothClear || (allowSlightWin && anyClear) ? "accept" : "reject";
        }

        store.upsertPair({
          judgeRunId: judgeRunId!,
          promptId: prompt.id,
          chosenSampleId: chosenId,
          rejectedSampleId: rejectedId,
          forwardWinner: fwd.winner,
          reverseWinner: rev.winner,
          consistent,
          margin: finalMargin,
          decision,
          reason: `正序: ${fwd.reason} | 反序: ${rev.reason}`,
          rawJson: JSON.stringify({ forward: fwd, reverse: rev, inputHash }),
        });

        if (decision === "accept") acceptedPairs++;
        else rejectedPairs++;
      },
      { signal: options.signal },
    );

    if (createdNewRun) {
      store.finishJudgeRun(judgeRunId, "completed", null);
    }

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
    if (judgeRunId !== undefined && createdNewRun) {
      const status = options.signal?.aborted ? "interrupted" : "error";
      store.finishJudgeRun(judgeRunId, status, publicErrorMessage(err));
    }
    throw err;
  } finally {
    store.close();
  }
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
    const judgeRunId = options.judgeRunId ?? store.getLatestJudgeRun()?.id;
    if (judgeRunId === undefined) {
      throw new Error("尚无裁判运行记录，请先执行 npm run dpo -- weimingzi judge");
    }
    const bundles = store.listAcceptedPairBundles(judgeRunId, {
      profile: options.profile,
      limit: options.limit ?? 30,
    });
    const markdown = formatDpoReviewMarkdown(bundles, { judgeRunId, seed: options.seed ?? 42 });
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, markdown, "utf8");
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
    const judgeRunId = options.judgeRunId ?? store.getLatestJudgeRun()?.id;
    if (judgeRunId === undefined) {
      throw new Error("尚无裁判运行记录，请先执行 npm run dpo -- weimingzi judge");
    }
    const bundles = store.listAcceptedPairBundles(judgeRunId, { profile: options.profile });
    const dataset = buildDpoExportDataset(bundles, {
      systemPrompt: options.systemPrompt,
      shuffle: options.shuffle ?? true,
      seed: options.seed ?? 42,
      valRatio: options.valRatio,
    });

    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, formatDpoJsonl(dataset.train), "utf8");

    let valOutPath: string | null = null;
    if (options.valRatio !== undefined) {
      valOutPath = resolve(
        options.valOutPath ??
          (outPath.endsWith(".jsonl")
            ? outPath.replace(/\.jsonl$/, ".val.jsonl")
            : `${outPath}.val.jsonl`),
      );
      await mkdir(dirname(valOutPath), { recursive: true });
      await writeFile(valOutPath, formatDpoJsonl(dataset.val), "utf8");
    }

    const manifestPath = `${outPath}.manifest.json`;
    await writeFile(
      manifestPath,
      JSON.stringify(
        {
          judgeRunId,
          dbPath,
          outPath,
          valOutPath,
          trainCount: dataset.train.length,
          valCount: dataset.val.length,
          trainVideoCount: dataset.trainVideoCount,
          valVideoCount: dataset.valVideoCount,
          profileDistribution: dataset.profileDistribution,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    return {
      dbPath,
      judgeRunId,
      outPath,
      valOutPath,
      manifestPath,
      trainCount: dataset.train.length,
      valCount: dataset.val.length,
      trainVideoCount: dataset.trainVideoCount,
      valVideoCount: dataset.valVideoCount,
      profileDistribution: dataset.profileDistribution,
    };
  } finally {
    store.close();
  }
}
