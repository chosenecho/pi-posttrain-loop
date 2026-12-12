import { callRole, type PiClient } from "../engine/index.js";
import { combineSignals, isOperationAborted, rethrowIfAborted, throwIfAborted } from "../shared/cancellation.js";
import { runConcurrentPool } from "../shared/concurrency.js";
import { bindRolePrompt } from "../shared/prompt-loader.js";
import { publicErrorMessage, toPublicError } from "../shared/public-error.js";
import {
  DEFAULT_CALL_MAX_ATTEMPTS,
  DEFAULT_CALL_RETRY_DELAY_MS,
  runWithRetry,
  validateCallMaxAttempts,
  validateCallRetryDelayMs,
} from "../shared/retry.js";
import { validateConcurrency } from "../shared/schema.js";
import { ALL_SFT_PROFILES, type Review, type SkillSnapshot } from "../shared/types.js";
import { createSeededRng, shuffleInPlace } from "../shared/utils.js";
import {
  computeBatchStats,
  DEFAULT_COT_CHECK_CONFIG,
  runRuleChecks,
  type CotBatchStats,
  type CotCheckConfig,
  type RuleCheckMetrics,
  type SourceProfile,
  type ThinkTier,
  type TraceStatInput,
} from "./checks.js";
import { cotJudgeRole, cotWriterRole } from "./roles.js";
import { CotStore, type CandidateTurn, type CotTraceDecision } from "./store.js";

function shuffleWithRng<T>(items: T[], rng: () => number): T[] {
  return shuffleInPlace([...items], rng);
}

/**
 * Deterministically selects up to `limit` turns balanced across (profile x lengthTier x turnNo) strata
 * while spreading picks across distinct videoKeys.
 */
export function selectStratifiedTurns(
  candidates: CandidateTurn[],
  limit: number,
  seed = 42,
): CandidateTurn[] {
  if (limit <= 0 || candidates.length === 0) return [];
  if (candidates.length <= limit) return [...candidates];

  const rng = createSeededRng(seed);
  const strata = new Map<string, CandidateTurn[]>();
  const tierOrder: ThinkTier[] = ["short", "medium", "long"];
  const profileOrder: SourceProfile[] = [...ALL_SFT_PROFILES];

  for (const turn of candidates) {
    const turnBucket = turn.turnNo >= 3 ? 3 : turn.turnNo;
    const key = `${turn.sourceProfile}:${turn.lengthTier}:t${turnBucket}`;
    const list = strata.get(key) ?? [];
    list.push(turn);
    strata.set(key, list);
  }

  for (const [key, list] of strata) {
    strata.set(key, shuffleWithRng(list, rng));
  }

  const orderedKeys: string[] = [];
  for (const profile of profileOrder) {
    for (const tier of tierOrder) {
      for (const turnBucket of [1, 2, 3]) {
        const key = `${profile}:${tier}:t${turnBucket}`;
        if (strata.has(key)) orderedKeys.push(key);
      }
    }
  }
  for (const key of strata.keys()) {
    if (!orderedKeys.includes(key)) orderedKeys.push(key);
  }

  const selected: CandidateTurn[] = [];
  const usedVideos = new Set<string>();
  let madeProgress = true;

  while (selected.length < limit && madeProgress) {
    madeProgress = false;
    for (const key of orderedKeys) {
      if (selected.length >= limit) break;
      const list = strata.get(key);
      if (!list || list.length === 0) continue;

      let pickIdx = list.findIndex((item) => !usedVideos.has(item.videoKey));
      if (pickIdx === -1) pickIdx = 0;

      const [picked] = list.splice(pickIdx, 1);
      selected.push(picked);
      usedVideos.add(picked.videoKey);
      madeProgress = true;
    }
  }

  return selected;
}

export interface AttemptAuditEntry {
  attemptNo: number;
  rulePassed: boolean;
  ruleIssues: string[];
  llmDecision: Review["decision"] | null;
  llmIssues: string[];
  feedback: string;
  charCount: number;
}

export interface CotBackfillOptions {
  store: CotStore;
  candidates: CandidateTurn[];
  client: PiClient;
  /** Optional dedicated client for `cot.judge` (defaults to `client`). */
  judgeClient?: PiClient;
  writerModel: string;
  judgeModel?: string | null;
  /** Pure writer system prompt (never mixed with skill text). */
  writerPrompt: string;
  /** Optional writer skill injected via `input.skill`. */
  writerSkill?: SkillSnapshot;
  /** Pure judge system prompt (omit to run rule checks only). */
  judgePrompt?: string;
  /** Optional judge skill injected via `input.skill`. */
  judgeSkill?: SkillSnapshot;
  maxRewrites?: number;
  concurrency?: number;
  callMaxAttempts?: number;
  callRetryDelayMs?: number;
  checkConfig?: CotCheckConfig;
  configSnapshot?: Record<string, unknown>;
  signal?: AbortSignal;
  onProgress?: (event: {
    completed: number;
    total: number;
    turn: CandidateTurn;
    decision: CotTraceDecision | "error";
  }) => void;
}

export interface CotBackfillResult {
  cotRunId: number;
  selectedTurns: number;
  stats: CotBatchStats;
}

function validateMaxRewrites(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 10) {
    throw new Error("maxRewrites 必须是 0–10 的整数");
  }
  return value;
}

export async function runCotBackfill(options: CotBackfillOptions): Promise<CotBackfillResult> {
  const signal = combineSignals(options.signal, options.store.signal);
  throwIfAborted(signal);
  const maxRewrites = validateMaxRewrites(options.maxRewrites ?? 6);
  const concurrency = validateConcurrency(options.concurrency ?? 10);
  const callMaxAttempts = validateCallMaxAttempts(options.callMaxAttempts ?? DEFAULT_CALL_MAX_ATTEMPTS);
  const callRetryDelayMs = validateCallRetryDelayMs(options.callRetryDelayMs ?? DEFAULT_CALL_RETRY_DELAY_MS);
  const checkConfig = options.checkConfig ?? DEFAULT_COT_CHECK_CONFIG;
  const useLlmJudge = Boolean(options.judgePrompt);
  const judgeClient = options.judgeClient ?? options.client;

  const boundWriter = bindRolePrompt(
    cotWriterRole,
    options.writerPrompt,
    options.writerSkill ? [options.writerSkill] : [],
  );
  const boundJudge = useLlmJudge
    ? bindRolePrompt(
        cotJudgeRole,
        options.judgePrompt!,
        options.judgeSkill ? [options.judgeSkill] : [],
      )
    : undefined;

  const skillsSnapshot = [
    ...(options.writerSkill ? [options.writerSkill] : []),
    ...(useLlmJudge && options.judgeSkill ? [options.judgeSkill] : []),
  ];

  const cotRunId = options.store.createCotRun({
    writerModel: options.writerModel,
    judgeModel: useLlmJudge ? (options.judgeModel ?? options.writerModel) : null,
    config: {
      maxRewrites,
      concurrency,
      callMaxAttempts,
      callRetryDelayMs,
      useLlmJudge,
      checkConfig,
      inputSchemaVersion: "v2-decoupled-skill-input",
      ...(options.configSnapshot ?? {}),
    },
    prompts: {
      writer: boundWriter.systemPrompt,
      ...(boundJudge ? { judge: boundJudge.systemPrompt } : {}),
    },
    skills: skillsSnapshot,
  });

  const statItems: TraceStatInput[] = new Array(options.candidates.length);
  let completedCount = 0;

  const scheduledCandidates = options.candidates.map((turn, index) => ({ turn, index }));
  if (concurrency > 1 && scheduledCandidates.length > 1) {
    // Launch longer turns first (LPT) to avoid long-tail stragglers at the end of a CoT batch.
    scheduledCandidates.sort((a, b) => b.turn.answer.length - a.turn.answer.length || a.index - b.index);
  }

  try {
    await runConcurrentPool(
      scheduledCandidates,
      concurrency,
      async ({ turn, index }, _slot, workerSignal) => {
        throwIfAborted(workerSignal);
        const traceId = options.store.startTrace({
          cotRunId,
          attemptId: turn.attemptId,
          resultId: turn.resultId,
          turnNo: turn.turnNo,
          lengthTier: turn.lengthTier,
        });

        const attemptsLog: AttemptAuditEntry[] = [];
        let lastRawOutput: string | null = null;
        let lastMetrics: RuleCheckMetrics | null = null;
        let lastLlmReview: Review | null = null;
        let rewriteCount = 0;

        try {
          let previousReasoning: string | undefined;
          let feedback: string | undefined;
          let finalDecision: CotTraceDecision = "drop";
          let finalReasoning: string | null = null;

          for (let attemptNo = 1; attemptNo <= maxRewrites + 1; attemptNo++) {
            throwIfAborted(workerSignal);
            rewriteCount = attemptNo - 1;
            const writerInput = {
              history: turn.history,
              question: turn.question,
              answer: turn.answer,
              toolSteps: turn.toolSteps,
              ...(previousReasoning !== undefined && feedback !== undefined
                ? { previousReasoning, feedback }
                : {}),
              ...(options.writerSkill ? { skill: options.writerSkill.body } : {}),
            };

            const writerResult = await runWithRetry({
              usageRef: [cotRunId, traceId],
              maxAttempts: callMaxAttempts,
              delayMs: callRetryDelayMs,
              signal: workerSignal,
              run: async () => {
                const res = await callRole(options.client, boundWriter, writerInput, { signal: workerSignal });
                const reasoning = boundWriter.parse(res.text, writerInput);
                if (!reasoning) {
                  throw toPublicError(new Error("cot.writer 返回空思考文本"), "model_output_invalid");
                }
                return { rawText: res.text, reasoning };
              },
            });

            lastRawOutput = writerResult.rawText;
            const reasoning = writerResult.reasoning;
            const ruleResult = runRuleChecks(reasoning, turn.answer, turn.lengthTier, checkConfig);
            lastMetrics = ruleResult.metrics;

            if (!ruleResult.passed) {
              attemptsLog.push({
                attemptNo,
                rulePassed: false,
                ruleIssues: ruleResult.issues,
                llmDecision: null,
                llmIssues: [],
                feedback: ruleResult.feedback,
                charCount: ruleResult.metrics.charCount,
              });
              previousReasoning = reasoning;
              feedback = ruleResult.feedback;
              continue;
            }

            if (!boundJudge) {
              attemptsLog.push({
                attemptNo,
                rulePassed: true,
                ruleIssues: [],
                llmDecision: null,
                llmIssues: [],
                feedback: "",
                charCount: ruleResult.metrics.charCount,
              });
              finalDecision = "pass";
              finalReasoning = reasoning;
              break;
            }

            const judgeInput = {
              history: turn.history,
              question: turn.question,
              answer: turn.answer,
              toolSteps: turn.toolSteps,
              reasoning,
              metrics: ruleResult.metrics,
              ...(options.judgeSkill ? { skill: options.judgeSkill.body } : {}),
            };
            const review = await runWithRetry({
              usageRef: [cotRunId, traceId],
              maxAttempts: callMaxAttempts,
              delayMs: callRetryDelayMs,
              signal: workerSignal,
              run: async () => {
                const res = await callRole(judgeClient, boundJudge, judgeInput, { signal: workerSignal });
                try {
                  return boundJudge.parse(res.text, judgeInput);
                } catch (err) {
                  throw toPublicError(err, "model_output_invalid");
                }
              },
            });

            lastLlmReview = review;
            attemptsLog.push({
              attemptNo,
              rulePassed: true,
              ruleIssues: [],
              llmDecision: review.decision,
              llmIssues: review.issues,
              feedback: review.feedback,
              charCount: ruleResult.metrics.charCount,
            });

            if (review.decision === "pass") {
              finalDecision = "pass";
              finalReasoning = reasoning;
              break;
            }
            if (review.decision === "drop") {
              finalDecision = "drop";
              finalReasoning = null;
              break;
            }
            previousReasoning = reasoning;
            feedback = review.feedback;
          }

          throwIfAborted(workerSignal);
          options.store.completeTrace(traceId, {
            status: "completed",
            decision: finalDecision,
            rewriteCount,
            reasoning: finalReasoning,
            checks: {
              finalMetrics: lastMetrics,
              llmReview: lastLlmReview,
              attempts: attemptsLog,
            },
            rawOutput: lastRawOutput,
            error: null,
          });

          statItems[index] = {
            status: "completed",
            decision: finalDecision,
            lengthTier: turn.lengthTier,
            reasoning: finalReasoning,
            metrics: lastMetrics,
            rewriteCount,
          };
          completedCount++;
          options.onProgress?.({ completed: completedCount, total: options.candidates.length, turn, decision: finalDecision });
        } catch (error) {
          const msg = publicErrorMessage(error);
          options.store.completeTrace(traceId, {
            status: "error",
            decision: null,
            rewriteCount,
            reasoning: null,
            checks: lastMetrics || attemptsLog.length > 0
              ? { finalMetrics: lastMetrics, llmReview: lastLlmReview, attempts: attemptsLog }
              : null,
            rawOutput: lastRawOutput,
            error: msg,
          });
          rethrowIfAborted(error, workerSignal);
          statItems[index] = {
            status: "error",
            decision: null,
            lengthTier: turn.lengthTier,
            reasoning: null,
            metrics: lastMetrics,
            rewriteCount,
          };
          completedCount++;
          options.onProgress?.({ completed: completedCount, total: options.candidates.length, turn, decision: "error" });
        }
      },
      { signal },
    );
    throwIfAborted(signal);
    options.store.finishCotRun(cotRunId, "completed");
  } catch (error) {
    const message = publicErrorMessage(error);
    options.store.interruptOwnedRun(cotRunId, message);
    options.store.finishCotRun(
      cotRunId,
      isOperationAborted(error) || signal?.aborted ? "interrupted" : "error",
      message,
    );
    rethrowIfAborted(error, signal);
    throw toPublicError(error);
  }

  return {
    cotRunId,
    selectedTurns: options.candidates.length,
    stats: computeBatchStats(statItems),
  };
}
