import {
  assembleRole,
  createLoopSession,
  runMultiTurnLoop,
  runReviseLoop,
  type ExecutionProfile,
  type LoopObserver,
  type PiRuntime,
} from "../engine/index.js";
import { combineSignals, isOperationAborted, rethrowIfAborted, throwIfAborted } from "../shared/cancellation.js";
import { createWarmupGate, runConcurrentPool } from "../shared/concurrency.js";
import { publicErrorMessage, toPublicError } from "../shared/public-error.js";
import {
  DEFAULT_CALL_RETRY_DELAY_MS,
  validateCallMaxAttempts,
  validateCallRetryDelayMs,
} from "../shared/retry.js";
import {
  nonEmpty,
  validateConcurrency,
  validateMaxAttempts,
  validateMaxTurns,
} from "../shared/schema.js";
import type {
  DatasetSplit,
  Review,
  RoleRunner,
  SearchAnswerRunner,
  ToolStep,
  TrainingMessage,
} from "../shared/types.js";
import { synthAnswerRole, synthFollowupRole, synthJudgeRole } from "./roles.js";
import type { DataMakerStore, TargetQuestionRow } from "./store/index.js";

export type LoadedQuestion = TargetQuestionRow;

export interface DialoguePrompts {
  answer: string;
  judge: string;
  followup?: string;
}

export interface RunDialogueBatchOptions {
  store: DataMakerStore;
  signal?: AbortSignal;
  runRole: RoleRunner;
  /** Optional multi-step tool-enabled answer runner used by `search` / `todo` / `clarify` profiles. */
  runSearchAnswer?: SearchAnswerRunner;
  prompts: DialoguePrompts;
  maxAttempts: number;
  maxTurns: number;
  concurrency?: number;
  callMaxAttempts?: number;
  callRetryDelayMs?: number;
  config: Record<string, unknown>;
  skills?: unknown[];
  exportPolicy?: Record<string, unknown>;
  split?: DatasetSplit;
  videoId?: string;
  questionIds?: number[];
  onlyUnjudged?: boolean;
  onProgress?: (message: string) => void;
}

export interface RunDialogueBatchSummary {
  runId: number;
  questions: number;
  maxAttempts: number;
  maxTurns: number;
  concurrency: number;
  outcomes: Record<string, number>;
  results: number;
  errors: number;
  integrityOk: boolean;
}

export function loadTargetQuestions(
  store: DataMakerStore,
  filter: {
    videoId?: string;
    questionIds?: number[];
    onlyUnjudged?: boolean;
    maxTurns?: number;
    split?: DatasetSplit;
    generationProfile?: string;
  },
): LoadedQuestion[] {
  return store.queryTargetQuestions(filter);
}

const SYNTH_ROLE_TO_DB_ROLE: Record<string, "answer" | "judge" | "followup"> = {
  "synth.answer": "answer",
  "synth.judge": "judge",
  "synth.followup": "followup",
};

function delegatedSynthProfile(roleId: string): ExecutionProfile {
  return {
    endpoint: { baseUrl: "delegated://synth", modelId: roleId, apiKey: "EMPTY", contextWindow: 1_048_576 },
    thinkingLevel: "high",
    maxTokens: 2048,
    timeoutMs: 90_000,
  };
}

/**
 * Unified SQLite-backed dialogue loop supporting both single-turn (maxTurns=1)
 * and turn-by-turn multi-turn (maxTurns>=2) generation powered by Pi Agent Loop Engine
 * (`assembleRole` + `runBatchPool` + `runMultiTurnLoop` + `runReviseLoop`).
 * No database write transaction is ever held while awaiting model network requests.
 */
export async function runDialogueBatch(options: RunDialogueBatchOptions): Promise<RunDialogueBatchSummary> {
  const { store, runRole, runSearchAnswer } = options;
  const signal = combineSignals(options.signal, store.signal);
  throwIfAborted(signal);
  const maxAttempts = validateMaxAttempts(options.maxAttempts);
  const concurrency = validateConcurrency(options.concurrency ?? 1);
  const callMaxAttempts = validateCallMaxAttempts(options.callMaxAttempts ?? 1);
  const callRetryDelayMs = validateCallRetryDelayMs(options.callRetryDelayMs ?? DEFAULT_CALL_RETRY_DELAY_MS);
  const maxTurns = validateMaxTurns(options.maxTurns);

  const answerPromptText = nonEmpty(options.prompts.answer, "回答系统提示词");
  const judgePromptText = nonEmpty(options.prompts.judge, "质检系统提示词");
  const followupPromptText = maxTurns > 1
    ? nonEmpty(options.prompts.followup, "多轮追问系统提示词")
    : undefined;

  const [compiledAnswer, compiledJudge, compiledFollowup] = await Promise.all([
    assembleRole(synthAnswerRole, {
      promptOverride: { kind: "inline", text: answerPromptText, label: "回答系统提示词" },
    }),
    assembleRole(synthJudgeRole, {
      promptOverride: { kind: "inline", text: judgePromptText, label: "质检系统提示词" },
    }),
    followupPromptText !== undefined
      ? assembleRole(synthFollowupRole, {
          promptOverride: { kind: "inline", text: followupPromptText, label: "多轮追问系统提示词" },
        })
      : Promise.resolve(undefined),
  ]);

  const questions = loadTargetQuestions(store, {
    videoId: options.videoId,
    questionIds: options.questionIds,
    onlyUnjudged: options.onlyUnjudged,
    maxTurns,
    split: options.split,
  });
  if (questions.length === 0) {
    throw new Error("未找到匹配的起始问题");
  }

  const promptSnapshot: Record<string, string> = {
    answer: compiledAnswer.systemPrompt,
    judge: compiledJudge.systemPrompt,
    ...(compiledFollowup ? { followup: compiledFollowup.systemPrompt } : {}),
  };

  const runId = store.createRun({
    kind: "answer_judge",
    maxAttempts,
    maxTurns,
    config: {
      ...options.config,
      concurrency,
      ...(callMaxAttempts > 1 ? { callMaxAttempts, callRetryDelayMs } : {}),
      ...(options.onlyUnjudged ? { onlyUnjudged: true } : {}),
    },
    prompts: promptSnapshot,
    skills: options.skills ?? [],
    exportPolicy: options.exportPolicy ?? { format: "messages_jsonl", training_enabled: false },
  });

  const runItemIdByQuestion = store.createRunItems(runId, questions.map((q) => q.id));
  let itemErrors = 0;

  // Per-step call metadata tracked cleanly via LoopObserver seam (zero SQLite inside engine).
  interface StepBinding {
    callId: number;
    progressPrefix: string;
    roleLabel: string;
  }
  const activeStepByKey = new Map<string, StepBinding>();
  const pendingStepContext = new Map<string, Omit<StepBinding, "callId"> & {
    role: "answer" | "judge" | "followup";
    turnId: number;
    attemptId?: number;
    inputRefs: Record<string, unknown>;
  }>();

  function createItemRuntime(item: LoadedQuestion): PiRuntime {
    return {
      async execute(request) {
        const started = performance.now();
        const roleId = request.profile.endpoint.modelId;
        const dbRole = SYNTH_ROLE_TO_DB_ROLE[roleId] ?? "answer";
        if (dbRole === "answer" && runSearchAnswer) {
          const result = await runSearchAnswer({
            role: "answer",
            roleId,
            systemPrompt: request.systemPrompt,
            input: {
              ...request.input,
              ...(item.questionMode && item.questionMode !== "direct" ? { _questionMode: item.questionMode } : {}),
              ...(item.taskSpec ? { _taskSpec: item.taskSpec } : {}),
            },
            signal: request.signal,
            onToolAttempt: request.onToolAttempt,
          });
          return {
            text: result.answer,
            ...(result.reasoningText !== undefined ? { reasoningText: result.reasoningText } : {}),
            toolSteps: result.toolSteps,
            toolAttempts: result.toolAttempts ?? [],
            durationMs: Math.round(performance.now() - started),
          };
        }
        const text = await runRole({
          role: dbRole,
          roleId,
          systemPrompt: request.systemPrompt,
          input: request.input,
          signal: request.signal,
          onToolAttempt: request.onToolAttempt,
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

  const observer: LoopObserver = {
    onStepStart(event) {
      const pending = pendingStepContext.get(event.stepKey);
      if (!pending) return;
      const callId = store.startModelCall({
        runId,
        role: pending.role,
        turnId: pending.turnId,
        attemptId: pending.attemptId ?? null,
        inputRefs: pending.inputRefs,
      });
      activeStepByKey.set(event.stepKey, {
        callId,
        progressPrefix: pending.progressPrefix,
        roleLabel: pending.roleLabel,
      });
    },
    onStepRetry(event) {
      const binding = activeStepByKey.get(event.stepKey);
      const delayText = event.nextDelayMs % 1000 === 0
        ? `${event.nextDelayMs / 1000}s`
        : `${event.nextDelayMs}ms`;
      options.onProgress?.(
        `${binding?.progressPrefix ?? `[${event.taskId}]`} ${binding?.roleLabel ?? event.roleId} 调用失败（第 ${event.attempt}/${event.maxAttempts} 次），${delayText} 后重试：${publicErrorMessage(event.error)}`,
      );
    },
    onToolAttempt(event) {
      const binding = activeStepByKey.get(event.stepKey);
      if (binding) {
        store.recordToolAttemptAudit(binding.callId, event.attempt);
      }
    },
    onStepError(event) {
      const binding = activeStepByKey.get(event.stepKey);
      if (!binding) return;
      const publicMsg = publicErrorMessage(event.error);
      const finalMsg = callMaxAttempts > 1 ? `重试 ${callMaxAttempts} 次后仍失败：${publicMsg}` : publicMsg;
      store.failModelCall(binding.callId, finalMsg, { outputText: event.rawOutput ?? null });
    },
  };

  const warmupGate = createWarmupGate();
  const loopPolicy = {
    maxTurns,
    maxRevisions: maxAttempts - 1,
    concurrency,
    callRetry: { maxAttempts: callMaxAttempts, delayMs: callRetryDelayMs },
    warmup: { enabled: concurrency > 1 },
    resolveExecution: (ctx: { roleId: string }) => delegatedSynthProfile(ctx.roleId),
  };

  try {
    await runConcurrentPool(
      questions,
      concurrency,
      async (item, _index, workerSignal) => {
        const session = createLoopSession({
          taskId: `q${item.id}`,
          runtime: createItemRuntime(item),
          policy: loopPolicy,
          signal: workerSignal,
          observer,
          warmupGate,
        });
        throwIfAborted(session.signal);
        const runItemId = runItemIdByQuestion.get(item.id)!;
        store.startRunItem(runItemId);

        const historyMessages: TrainingMessage[] = [];
        const historyRefs: Array<{ turn_id: number; attempt_id: number }> = [];

        const registerPending = (
          roleId: string,
          stage: string,
          turnNo: number,
          attemptNo: number,
          meta: Omit<StepBinding, "callId"> & {
            role: "answer" | "judge" | "followup";
            turnId: number;
            attemptId?: number;
            inputRefs: Record<string, unknown>;
          },
        ): string => {
          const stepKey = `${session.taskId}|t=${turnNo}|a=${attemptNo}|s=${stage}|r=${roleId}`;
          pendingStepContext.set(stepKey, meta);
          return stepKey;
        };

        await runMultiTurnLoop<string, { turnId: number; attemptId: number; user: string; answer: string }>({
          maxTurns,
          initialInput: item.question,
          signal: session.signal,
          runTurn: async ({ turnNo, input: currentUserContent }) => {
            const turnId = store.createTurn({
              runItemId,
              turnNo,
              ...(turnNo > 1 ? { userContent: currentUserContent } : {}),
            });

            let previousAttemptId: number | undefined;
            let turnPassedAttemptId: number | undefined;
            let turnPassedAnswer = "";
            let turnAborted = false;

            const reviseRes = await runReviseLoop<
              { attemptId: number; answer: string; toolSteps: ToolStep[] },
              Review
            >({
              maxAttempts,
              signal: session.signal,
              produce: async ({ attemptNo, previousArtifact, feedback }) => {
                const attemptId = store.startAttempt({ turnId, attemptNo });
                const attemptTag = `[q${item.id}:t${turnNo}/${maxTurns}:a${attemptNo}]`;
                const answerInputRefs: Record<string, unknown> = {
                  material: { material_id: item.materialId, field: "content" },
                  ...(turnNo === 1
                    ? { question: { question_id: item.id, field: "question" } }
                    : { history: [...historyRefs], user: { turn_id: turnId, field: "user_content" } }),
                  ...(attemptNo > 1 && previousAttemptId !== undefined
                    ? {
                        previousAnswer: { attempt_id: previousAttemptId, field: "answer" },
                        feedback: { attempt_id: previousAttemptId, field: "feedback" },
                      }
                    : {}),
                };
                const stepKey = registerPending(compiledAnswer.spec.id, "answer", turnNo, attemptNo, {
                  role: "answer",
                  turnId,
                  attemptId,
                  inputRefs: answerInputRefs,
                  progressPrefix: attemptTag,
                  roleLabel: runSearchAnswer ? "answer(search)" : "answer",
                });

                try {
                  const answerStep = await session.invoke(
                    compiledAnswer,
                    {
                      material: item.materialContent,
                      history: [...historyMessages],
                      question: currentUserContent,
                      ...(attemptNo > 1 && previousArtifact && feedback !== undefined
                        ? { previousAnswer: previousArtifact.answer, feedback }
                        : {}),
                      questionMode: item.questionMode,
                      taskSpec: item.taskSpec ?? undefined,
                    },
                    {
                      stage: "answer",
                      turnNo,
                      attemptNo,
                      inputRefs: answerInputRefs,
                      warmupKey: `${item.materialId}:answer`,
                    },
                  );
                  const callId = activeStepByKey.get(stepKey)!.callId;
                  store.commitAnswer(
                    callId,
                    answerStep.rawText,
                    attemptId,
                    answerStep.parsed,
                    answerStep.toolSteps.length > 0 ? answerStep.toolSteps : undefined,
                  );
                  return { attemptId, answer: answerStep.parsed, toolSteps: answerStep.toolSteps };
                } catch (error) {
                  const msg = publicErrorMessage(error);
                  store.failDialogueAttempt(runItemId, turnId, attemptId, msg);
                  rethrowIfAborted(error, session.signal);
                  itemErrors++;
                  turnAborted = true;
                  options.onProgress?.(`${attemptTag} answer error${callMaxAttempts > 1 ? "（已丢弃本题）" : ""}: ${msg}`);
                  throw error;
                } finally {
                  pendingStepContext.delete(stepKey);
                  activeStepByKey.delete(stepKey);
                }
              },
              judge: async ({ attemptNo, artifact }) => {
                const attemptTag = `[q${item.id}:t${turnNo}/${maxTurns}:a${attemptNo}]`;
                const judgeInputRefs: Record<string, unknown> = {
                  material: { material_id: item.materialId, field: "content" },
                  ...(turnNo === 1
                    ? { question: { question_id: item.id, field: "question" } }
                    : { history: [...historyRefs], user: { turn_id: turnId, field: "user_content" } }),
                  answer: { attempt_id: artifact.attemptId, field: "answer" },
                  ...(artifact.toolSteps.length > 0
                    ? { toolSteps: { attempt_id: artifact.attemptId, count: artifact.toolSteps.length } }
                    : {}),
                };
                const stepKey = registerPending(compiledJudge.spec.id, "judge", turnNo, attemptNo, {
                  role: "judge",
                  turnId,
                  attemptId: artifact.attemptId,
                  inputRefs: judgeInputRefs,
                  progressPrefix: attemptTag,
                  roleLabel: "judge",
                });

                try {
                  const judgeStep = await session.invoke(
                    compiledJudge,
                    {
                      material: item.materialContent,
                      history: [...historyMessages],
                      question: currentUserContent,
                      answer: artifact.answer,
                      questionMode: item.questionMode,
                      taskSpec: item.taskSpec ?? undefined,
                      toolSteps: artifact.toolSteps,
                    },
                    {
                      stage: "judge",
                      turnNo,
                      attemptNo,
                      inputRefs: judgeInputRefs,
                      warmupKey: `${item.materialId}:judge`,
                    },
                  );
                  const callId = activeStepByKey.get(stepKey)!.callId;
                  const review = judgeStep.parsed;
                  const isFinalTurn = turnNo === maxTurns;
                  const exhaustedBudget = review.decision === "revise" && attemptNo === maxAttempts;

                  store.commitJudgeOutcome({
                    runItemId,
                    turnId,
                    turnNo,
                    attemptId: artifact.attemptId,
                    judgeCallId: callId,
                    judgeOutputText: judgeStep.rawText,
                    review,
                    isFinalTurn,
                    exhaustedBudget,
                  });

                  options.onProgress?.(`[q${item.id}:t${turnNo}/${maxTurns}:a${attemptNo}(${artifact.answer.length}字)] ${review.decision}`);

                  if (review.decision === "pass") {
                    turnPassedAttemptId = artifact.attemptId;
                    turnPassedAnswer = artifact.answer;
                  } else if (review.decision === "revise" && !exhaustedBudget) {
                    previousAttemptId = artifact.attemptId;
                  }

                  return { decision: review.decision, feedback: review.feedback, review };
                } catch (error) {
                  const msg = publicErrorMessage(error);
                  store.failDialogueAttempt(runItemId, turnId, artifact.attemptId, msg);
                  rethrowIfAborted(error, session.signal);
                  itemErrors++;
                  turnAborted = true;
                  options.onProgress?.(`${attemptTag} judge error${callMaxAttempts > 1 ? "（已丢弃本题）" : ""}: ${msg}`);
                  throw error;
                } finally {
                  pendingStepContext.delete(stepKey);
                  activeStepByKey.delete(stepKey);
                }
              },
            }).catch((error) => {
              rethrowIfAborted(error, session.signal);
              return { status: "exhausted" as const, attempts: [] };
            });

            if (turnAborted || reviseRes.status !== "pass" || turnPassedAttemptId === undefined) {
              return { status: "abort" };
            }

            historyMessages.push(
              { role: "user", content: currentUserContent },
              { role: "assistant", content: turnPassedAnswer },
            );
            historyRefs.push({ turn_id: turnId, attempt_id: turnPassedAttemptId });

            return {
              status: "pass",
              result: { turnId, attemptId: turnPassedAttemptId, user: currentUserContent, answer: turnPassedAnswer },
            };
          },
          decideNext: async ({ turnNo, lastResult }) => {
            if (!compiledFollowup) return { action: "stop" };
            const turnTag = `[q${item.id}:t${turnNo}/${maxTurns}]`;
            const followupInputRefs: Record<string, unknown> = {
              material: { material_id: item.materialId, field: "content" },
              history: [...historyRefs],
            };
            const stepKey = registerPending(compiledFollowup.spec.id, "followup", turnNo, 1, {
              role: "followup",
              turnId: lastResult.turnId,
              inputRefs: followupInputRefs,
              progressPrefix: turnTag,
              roleLabel: "followup",
            });
            try {
              const followupStep = await session.invoke(
                compiledFollowup,
                { material: item.materialContent, history: [...historyMessages] },
                {
                  stage: "followup",
                  turnNo,
                  attemptNo: 1,
                  inputRefs: followupInputRefs,
                  warmupKey: `${item.materialId}:followup`,
                },
              );
              const callId = activeStepByKey.get(stepKey)!.callId;
              store.finishModelCall(callId, followupStep.rawText);
              if (followupStep.parsed.action === "stop") {
                store.finalizePassedRunItem(runItemId, turnNo);
                options.onProgress?.(`${turnTag} followup stop -> finalized (${turnNo} turns)`);
                return { action: "stop" };
              }
              return { action: "continue", nextInput: followupStep.parsed.user };
            } catch (error) {
              const msg = publicErrorMessage(error);
              store.finishRunItemNonPass(runItemId, "error", { error: msg });
              rethrowIfAborted(error, session.signal);
              itemErrors++;
              options.onProgress?.(`${turnTag} followup error${callMaxAttempts > 1 ? "（已丢弃本题）" : ""}: ${msg}`);
              return { action: "stop" };
            } finally {
              pendingStepContext.delete(stepKey);
              activeStepByKey.delete(stepKey);
            }
          },
        });
      },
      { signal },
    );
    throwIfAborted(signal);
    store.finishRun(runId, "completed");
  } catch (error) {
    const message = publicErrorMessage(error);
    store.interruptOwnedRun(runId, message);
    store.finishRun(
      runId,
      isOperationAborted(error) || signal?.aborted ? "interrupted" : "error",
      { error: message },
    );
    rethrowIfAborted(error, signal);
    throw toPublicError(error);
  }

  const outcomes = store.queryOutcomeCounts(runId);
  const results = store.exportRunSamples(runId).length;
  const integrity = store.checkIntegrity();

  return {
    runId,
    questions: questions.length,
    maxAttempts,
    maxTurns,
    concurrency,
    outcomes,
    results,
    errors: itemErrors,
    integrityOk: integrity.ok,
  };
}
