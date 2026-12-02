import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assembleRole,
  composeSystemPromptWithSkills,
  parseOptionalInt,
  parseOptionalThinkingLevel,
  runBatchPool,
  runReviseLoop,
  type ExecutionProfile,
  type PiRuntime,
} from "../engine/index.js";
import { resolveApiEndpoint } from "../shared/api-config.js";
import { combineSignals, isOperationAborted, rethrowIfAborted, throwIfAborted } from "../shared/cancellation.js";
import { MAX_REQUEST_MIN_INTERVAL_MS } from "../shared/concurrency.js";
import { DEFAULT_PROMPTS_DIR, DEFAULT_SKILLS_DIR } from "../shared/paths.js";
import {
  createPiRunner,
  readPiConfig,
  type PiConfig,
} from "../shared/pi-runner.js";
import { publicErrorMessage, toPublicError } from "../shared/public-error.js";
import {
  DEFAULT_CALL_MAX_ATTEMPTS,
  DEFAULT_CALL_RETRY_DELAY_MS,
  validateCallMaxAttempts,
  validateCallRetryDelayMs,
} from "../shared/retry.js";
import { nonEmpty, validateConcurrency } from "../shared/schema.js";
import { readSkillFile } from "../shared/skill-loader.js";
import { ALL_SYNTH_PROFILES, type Review, type RoleRunner, type Skill } from "../shared/types.js";
import { createSeededRng, shuffleInPlace } from "../shared/utils.js";
import {
  computeBatchStats,
  DEFAULT_REASONING_CHECK_CONFIG,
  runRuleChecks,
  type ReasoningBatchStats,
  type ReasoningCheckConfig,
  type RuleCheckMetrics,
  type SourceProfile,
  type ThinkTier,
  type TraceStatInput,
} from "./checks.js";
import { cotJudgeRole, cotWriterRole } from "./roles.js";
import {
  ReasoningStore,
  type CandidateTurn,
  type ReasoningTraceDecision,
} from "./store.js";

export const DEFAULT_REASONING_WRITER_SKILL = join(DEFAULT_SKILLS_DIR, "reasoning-writer/SKILL.md");
export const DEFAULT_REASONING_JUDGE_SKILL = join(DEFAULT_SKILLS_DIR, "reasoning-judge/SKILL.md");
export const DEFAULT_REASONING_PROMPTS_DIR = DEFAULT_PROMPTS_DIR;

export function readReasoningWriterSkill(path = DEFAULT_REASONING_WRITER_SKILL): Promise<Skill> {
  return readSkillFile(path, "思考补写 Skill");
}

export function readReasoningJudgeSkill(path = DEFAULT_REASONING_JUDGE_SKILL): Promise<Skill> {
  return readSkillFile(path, "思考质检 Skill");
}

export async function readReasoningPrompts(directory = DEFAULT_REASONING_PROMPTS_DIR): Promise<{
  writer: string;
  judge: string;
}> {
  const [writer, judge] = await Promise.all([
    readFile(join(directory, "reasoning-writer.md"), "utf8"),
    readFile(join(directory, "reasoning-judge.md"), "utf8"),
  ]);
  return {
    writer: nonEmpty(writer, "reasoning-writer 系统提示词"),
    judge: nonEmpty(judge, "reasoning-judge 系统提示词"),
  };
}

export function composeReasoningWriterPrompt(systemPrompt: string, skillBody: string): string {
  return composeSystemPromptWithSkills(systemPrompt, [{ xmlTag: "reasoning-writer", body: skillBody }]);
}

export function composeReasoningJudgePrompt(systemPrompt: string, skillBody: string): string {
  return composeSystemPromptWithSkills(systemPrompt, [{ xmlTag: "reasoning-judge", body: skillBody }]);
}

/**
 * Reads independent REASONING_* and REASONING_JUDGE_* API configs with automatic fallback
 * to the standard LLM_* variables in .env. Uses native `cot.writer` / `cot.judge` role IDs.
 */
export function readReasoningPiConfigs(env: NodeJS.ProcessEnv = process.env): {
  writer: PiConfig;
  judge: PiConfig;
} {
  const writerEndpoint = resolveApiEndpoint({
    baseUrl: env.REASONING_BASE_URL?.trim() || env.LLM_BASE_URL,
    apiKey: env.REASONING_API_KEY,
    fallbacks: [{ baseUrl: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY }],
    baseUrlLabel: "REASONING_BASE_URL / LLM_BASE_URL",
    apiKeyLabel: "REASONING_API_KEY",
  });
  const baseEnv: NodeJS.ProcessEnv = {
    ...env,
    LLM_BASE_URL: writerEndpoint.baseUrl,
    LLM_MODEL: env.REASONING_MODEL?.trim() || env.LLM_MODEL,
    LLM_API_KEY: writerEndpoint.apiKey,
  };
  const writerBase = readPiConfig(baseEnv);
  const writerThinking = parseOptionalThinkingLevel(env.REASONING_THINKING_LEVEL, "REASONING_THINKING_LEVEL")
    ?? writerBase.roleThinkingLevels?.["cot.writer"]
    ?? writerBase.thinkingLevel
    ?? "high";
  const writer: PiConfig = {
    ...writerBase,
    maxTokens: parseOptionalInt(env.REASONING_MAX_TOKENS, "REASONING_MAX_TOKENS", 128, writerBase.contextWindow - 1)
      ?? writerBase.maxTokens,
    timeoutMs: parseOptionalInt(env.REASONING_TIMEOUT_MS, "REASONING_TIMEOUT_MS", 1000, 3_600_000)
      ?? writerBase.timeoutMs,
    minIntervalMs: parseOptionalInt(env.REASONING_MIN_INTERVAL_MS, "REASONING_MIN_INTERVAL_MS", 0, MAX_REQUEST_MIN_INTERVAL_MS)
      ?? writerBase.minIntervalMs,
    thinkingLevel: writerThinking,
    roleThinkingLevels: { "cot.writer": writerThinking },
  };

  const judgeEndpoint = resolveApiEndpoint({
    baseUrl: env.REASONING_JUDGE_BASE_URL?.trim() || env.LLM_BASE_URL?.trim() || writerEndpoint.baseUrl,
    apiKey: env.REASONING_JUDGE_API_KEY,
    fallbacks: [
      { baseUrl: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY },
      writerEndpoint,
    ],
    baseUrlLabel: "REASONING_JUDGE_BASE_URL / LLM_BASE_URL / REASONING_BASE_URL",
    apiKeyLabel: "REASONING_JUDGE_API_KEY",
  });
  const judgeEnv: NodeJS.ProcessEnv = {
    ...env,
    LLM_BASE_URL: judgeEndpoint.baseUrl,
    LLM_MODEL: env.REASONING_JUDGE_MODEL?.trim() || env.LLM_MODEL || env.REASONING_MODEL,
    LLM_API_KEY: judgeEndpoint.apiKey,
  };
  const judgeBase = readPiConfig(judgeEnv);
  const judgeThinking = parseOptionalThinkingLevel(env.REASONING_JUDGE_THINKING_LEVEL, "REASONING_JUDGE_THINKING_LEVEL")
    ?? judgeBase.roleThinkingLevels?.["cot.judge"]
    ?? judgeBase.thinkingLevel
    ?? "high";
  const judge: PiConfig = {
    ...judgeBase,
    minIntervalMs: parseOptionalInt(env.REASONING_JUDGE_MIN_INTERVAL_MS, "REASONING_JUDGE_MIN_INTERVAL_MS", 0, MAX_REQUEST_MIN_INTERVAL_MS)
      ?? judgeBase.minIntervalMs,
    thinkingLevel: judgeThinking,
    roleThinkingLevels: { "cot.judge": judgeThinking },
  };

  return { writer, judge };
}

export function createReasoningRunners(configs: { writer: PiConfig; judge: PiConfig }): {
  runWriter: RoleRunner;
  runJudge: RoleRunner;
} {
  return {
    runWriter: createPiRunner(configs.writer),
    runJudge: createPiRunner(configs.judge),
  };
}

function shuffleWithRng<T>(items: T[], rng: () => number): T[] {
  return shuffleInPlace([...items], rng);
}

/**
 * Deterministically selects up to `limit` turns balanced across (lengthTier x turnNo) strata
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
  const profileOrder: SourceProfile[] = [...ALL_SYNTH_PROFILES];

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

export interface ReasoningBackfillOptions {
  store: ReasoningStore;
  candidates: CandidateTurn[];
  runWriter: RoleRunner;
  runJudge?: RoleRunner;
  writerModel: string;
  judgeModel?: string | null;
  writerPrompt: string;
  writerSkill: Skill;
  writerSkillPath?: string;
  judgePrompt?: string;
  judgeSkill?: Skill;
  judgeSkillPath?: string;
  maxRewrites?: number;
  concurrency?: number;
  callMaxAttempts?: number;
  callRetryDelayMs?: number;
  checkConfig?: ReasoningCheckConfig;
  configSnapshot?: Record<string, unknown>;
  signal?: AbortSignal;
  onProgress?: (event: {
    completed: number;
    total: number;
    turn: CandidateTurn;
    decision: ReasoningTraceDecision | "error";
  }) => void;
}

export interface ReasoningBackfillResult {
  reasoningRunId: number;
  selectedTurns: number;
  stats: ReasoningBatchStats;
}

function validateMaxRewrites(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 10) {
    throw new Error("maxRewrites 必须是 0–10 的整数");
  }
  return value;
}

function createDelegatedCotRuntime(runWriter: RoleRunner, runJudge?: RoleRunner): PiRuntime {
  return {
    async execute(request) {
      const started = performance.now();
      const roleId = request.profile.endpoint.modelId;
      const runner = roleId === "cot.judge" ? runJudge : runWriter;
      if (!runner) throw new Error(`Missing CoT runner for role ${roleId}`);
      const text = await runner({
        role: roleId,
        systemPrompt: request.systemPrompt,
        input: request.input,
        signal: request.signal,
      });
      return {
        text,
        toolSteps: [],
        toolAttempts: [],
        durationMs: Math.round(performance.now() - started),
      };
    },
  };
}

function delegatedCotProfile(roleId: string): ExecutionProfile {
  return {
    endpoint: { baseUrl: "delegated://cot", modelId: roleId, apiKey: "EMPTY", contextWindow: 1_048_576 },
    thinkingLevel: "high",
    maxTokens: 2048,
    timeoutMs: 90_000,
  };
}

export async function runReasoningBackfill(options: ReasoningBackfillOptions): Promise<ReasoningBackfillResult> {
  const signal = combineSignals(options.signal, options.store.signal);
  throwIfAborted(signal);
  const maxRewrites = validateMaxRewrites(options.maxRewrites ?? 6);
  const concurrency = validateConcurrency(options.concurrency ?? 10);
  const callMaxAttempts = validateCallMaxAttempts(options.callMaxAttempts ?? DEFAULT_CALL_MAX_ATTEMPTS);
  const callRetryDelayMs = validateCallRetryDelayMs(options.callRetryDelayMs ?? DEFAULT_CALL_RETRY_DELAY_MS);
  const checkConfig = options.checkConfig ?? DEFAULT_REASONING_CHECK_CONFIG;
  const useLlmJudge = Boolean(options.runJudge && options.judgePrompt && options.judgeSkill);

  const compiledWriter = await assembleRole(cotWriterRole, {
    promptOverride: { kind: "inline", text: options.writerPrompt, label: "reasoning-writer 系统提示词" },
    skills: [{
      slot: "reasoning-writer",
      path: options.writerSkillPath,
      skill: options.writerSkill,
    }],
  });

  const compiledJudge = useLlmJudge
    ? await assembleRole(cotJudgeRole, {
        promptOverride: { kind: "inline", text: options.judgePrompt!, label: "reasoning-judge 系统提示词" },
        skills: [{
          slot: "reasoning-judge",
          path: options.judgeSkillPath ?? DEFAULT_REASONING_JUDGE_SKILL,
          skill: options.judgeSkill!,
        }],
      })
    : undefined;

  const skillsSnapshot = [
    ...compiledWriter.skillSnapshots,
    ...(compiledJudge ? compiledJudge.skillSnapshots : []),
  ];

  const reasoningRunId = options.store.createReasoningRun({
    writerModel: options.writerModel,
    judgeModel: useLlmJudge ? (options.judgeModel ?? options.writerModel) : null,
    config: {
      maxRewrites,
      concurrency,
      callMaxAttempts,
      callRetryDelayMs,
      useLlmJudge,
      checkConfig,
      ...(options.configSnapshot ?? {}),
    },
    prompts: {
      writer: compiledWriter.systemPrompt,
      ...(compiledJudge ? { judge: compiledJudge.systemPrompt } : {}),
    },
    skills: skillsSnapshot,
  });

  const statItems: TraceStatInput[] = new Array(options.candidates.length);
  let completedCount = 0;

  try {
    await runBatchPool({
      tasks: options.candidates,
      getTaskId: (turn) => `cot:${turn.resultId}:t${turn.turnNo}:a${turn.attemptId}`,
      runtime: createDelegatedCotRuntime(options.runWriter, options.runJudge),
      policy: {
        maxRevisions: maxRewrites,
        concurrency,
        callRetry: { maxAttempts: callMaxAttempts, delayMs: callRetryDelayMs },
        resolveExecution: (ctx) => delegatedCotProfile(ctx.roleId),
      },
      signal,
      worker: async (turn, session, index) => {
        throwIfAborted(session.signal);
        const traceId = options.store.startTrace({
          reasoningRunId,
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
          const reviseResult = await runReviseLoop<
            { reasoning: string; metrics: RuleCheckMetrics },
            Review | null
          >({
            maxAttempts: maxRewrites + 1,
            signal: session.signal,
            produce: async ({ attemptNo, previousArtifact, feedback }) => {
              rewriteCount = attemptNo - 1;
              const writerStep = await session.invoke(
                compiledWriter,
                {
                  history: turn.history,
                  question: turn.question,
                  answer: turn.answer,
                  toolSteps: turn.toolSteps,
                  ...(previousArtifact && feedback !== undefined
                    ? { previousReasoning: previousArtifact.reasoning, feedback }
                    : {}),
                },
                { stage: "write", turnNo: turn.turnNo, attemptNo },
              );
              lastRawOutput = writerStep.rawText;
              const ruleResult = runRuleChecks(writerStep.parsed, turn.answer, turn.lengthTier, checkConfig);
              lastMetrics = ruleResult.metrics;
              return { reasoning: writerStep.parsed, metrics: ruleResult.metrics };
            },
            hostVerify: ({ attemptNo, artifact }) => {
              const ruleResult = runRuleChecks(artifact.reasoning, turn.answer, turn.lengthTier, checkConfig);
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
                return { decision: "revise", feedback: ruleResult.feedback, review: null };
              }
              if (!compiledJudge) {
                attemptsLog.push({
                  attemptNo,
                  rulePassed: true,
                  ruleIssues: [],
                  llmDecision: null,
                  llmIssues: [],
                  feedback: "",
                  charCount: ruleResult.metrics.charCount,
                });
                return { decision: "pass", review: null };
              }
              return { decision: "pass" };
            },
            ...(compiledJudge
              ? {
                  judge: async ({ attemptNo, artifact }) => {
                    const judgeStep = await session.invoke(
                      compiledJudge,
                      {
                        history: turn.history,
                        question: turn.question,
                        answer: turn.answer,
                        toolSteps: turn.toolSteps,
                        reasoning: artifact.reasoning,
                        metrics: artifact.metrics,
                      },
                      { stage: "judge", turnNo: turn.turnNo, attemptNo },
                    );
                    const review = judgeStep.parsed;
                    lastLlmReview = review;
                    attemptsLog.push({
                      attemptNo,
                      rulePassed: true,
                      ruleIssues: [],
                      llmDecision: review.decision,
                      llmIssues: review.issues,
                      feedback: review.feedback,
                      charCount: artifact.metrics.charCount,
                    });
                    return {
                      decision: review.decision,
                      feedback: review.feedback,
                      review,
                    };
                  },
                }
              : {}),
          });

          const finalDecision: ReasoningTraceDecision = reviseResult.status === "pass" ? "pass" : "drop";
          const finalReasoning = finalDecision === "pass" ? (reviseResult.artifact?.reasoning ?? null) : null;

          throwIfAborted(session.signal);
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
          rethrowIfAborted(error, session.signal);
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
    });
    throwIfAborted(signal);
    options.store.finishReasoningRun(reasoningRunId, "completed");
  } catch (error) {
    const message = publicErrorMessage(error);
    options.store.interruptOwnedRun(reasoningRunId, message);
    options.store.finishReasoningRun(
      reasoningRunId,
      isOperationAborted(error) || signal?.aborted ? "interrupted" : "error",
      message,
    );
    rethrowIfAborted(error, signal);
    throw toPublicError(error);
  }

  return {
    reasoningRunId,
    selectedTurns: options.candidates.length,
    stats: computeBatchStats(statItems),
  };
}
