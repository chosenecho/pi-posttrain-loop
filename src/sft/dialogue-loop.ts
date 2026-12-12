import {
  callRole,
  createEnvLogger,
  type Logger,
  type PiCallOptions,
  type PiClient,
  type PiModelOptions,
} from "../engine/index.js";
import { combineSignals, isOperationAborted, rethrowIfAborted, throwIfAborted } from "../shared/cancellation.js";
import { createWarmupGate, interleaveByKey, runConcurrentPool } from "../shared/concurrency.js";
import { bindRolePrompt, type CompiledRole } from "../shared/prompt-loader.js";
import { publicErrorMessage, toPublicError } from "../shared/public-error.js";
import {
  DEFAULT_CALL_RETRY_DELAY_MS,
  runWithRetry,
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
  SkillSnapshot,
  ToolStep,
  TrainingMessage,
} from "../shared/types.js";
import {
  sftAnswerRole,
  sftFollowupRole,
  sftJudgeRole,
  type SftAnswerContext,
} from "./roles.js";
import type { DataMakerStore, TargetQuestionRow } from "./store/index.js";
import {
  buildSftAnswerTools,
  computeSftAnswerMaxToolRounds,
  type SftAnswerToolDeps,
} from "./tools.js";

export type LoadedQuestion = TargetQuestionRow;

export interface DialogueRoleSkills {
  readonly answer?: SkillSnapshot;
  readonly judge?: SkillSnapshot;
  readonly followup?: SkillSnapshot;
}

export interface DialogueRoleCallOptions {
  readonly answer?: PiModelOptions;
  readonly judge?: PiModelOptions;
  readonly followup?: PiModelOptions;
}

export interface RunDialogueBatchOptions {
  readonly store: DataMakerStore;
  readonly signal?: AbortSignal;
  readonly client: PiClient;
  /** Optional dynamic tool dependencies mounted on `sft.answer` calls (search / todo / clarify). */
  readonly answerTools?: SftAnswerToolDeps;
  /** Pure system prompts loaded from `prompts/*.md` (never concatenated with skill content). */
  readonly prompts: {
    readonly answer: string;
    readonly judge: string;
    readonly followup?: string;
  };
  /** Optional skills injected separately into each role's `input.skill`. */
  readonly skills?: DialogueRoleSkills;
  /** Optional per-role Pi model/thinking/maxTokens/timeout overrides. */
  readonly roleCallOptions?: DialogueRoleCallOptions;
  readonly maxAttempts: number;
  readonly maxTurns: number;
  readonly concurrency?: number;
  readonly callMaxAttempts?: number;
  readonly callRetryDelayMs?: number;
  readonly config: Record<string, unknown>;
  readonly exportPolicy?: Record<string, unknown>;
  readonly videoId?: string;
  readonly questionIds?: number[];
  readonly onlyUnjudged?: boolean;
  readonly generationProfile?: string;
  readonly logger?: Logger;
  readonly onProgress?: (message: string) => void;
}

export interface RunDialogueBatchSummary {
  readonly runId: number;
  readonly questions: number;
  readonly maxAttempts: number;
  readonly maxTurns: number;
  readonly concurrency: number;
  readonly outcomes: Record<string, number>;
  readonly results: number;
  readonly errors: number;
  readonly integrityOk: boolean;
}

export function loadTargetQuestions(
  store: DataMakerStore,
  filter: {
    videoId?: string;
    questionIds?: number[];
    onlyUnjudged?: boolean;
    maxTurns?: number;
    generationProfile?: string;
  },
): LoadedQuestion[] {
  return store.queryTargetQuestions({
    videoId: filter.videoId,
    questionIds: filter.questionIds,
    onlyUnjudged: filter.onlyUnjudged,
    maxTurns: filter.maxTurns,
    generationProfile: filter.generationProfile,
  });
}

/**
 * SFT multi-turn dialogue & judging loop over `PiClient` + `callRole`.
 * System prompts contain only `prompts/*.md`; optional skills are passed inside `input.skill`.
 * No database write transaction is ever held while awaiting model network requests.
 */
export async function runDialogueBatch(options: RunDialogueBatchOptions, prepared?: LoadedQuestion[]): Promise<RunDialogueBatchSummary> {
  const { store, client, answerTools } = options;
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

  const boundAnswer = bindRolePrompt(sftAnswerRole, answerPromptText);
  const boundJudge = bindRolePrompt(sftJudgeRole, judgePromptText);
  const boundFollowup = followupPromptText !== undefined
    ? bindRolePrompt(sftFollowupRole, followupPromptText)
    : undefined;

  const questions = prepared ?? loadTargetQuestions(store, {
    videoId: options.videoId,
    questionIds: options.questionIds,
    onlyUnjudged: options.onlyUnjudged,
    maxTurns,
    generationProfile: options.generationProfile,
  });
  if (questions.length === 0) {
    throw new Error("未找到匹配的起始问题");
  }

  const promptSnapshot: Record<string, string> = {
    answer: boundAnswer.systemPrompt,
    judge: boundJudge.systemPrompt,
    ...(boundFollowup ? { followup: boundFollowup.systemPrompt } : {}),
  };

  const skillSnapshots: SkillSnapshot[] = [
    ...(options.skills?.answer ? [options.skills.answer] : []),
    ...(options.skills?.judge ? [options.skills.judge] : []),
    ...(options.skills?.followup ? [options.skills.followup] : []),
  ];

  const runId = store.createRun({
    kind: "answer_judge",
    maxAttempts,
    maxTurns,
    config: {
      ...options.config,
      concurrency,
      ...(callMaxAttempts > 1 ? { callMaxAttempts, callRetryDelayMs } : {}),
    },
    prompts: promptSnapshot,
    skills: skillSnapshots,
    exportPolicy: options.exportPolicy ?? {
      format: "messages_jsonl",
      split: "train",
      training_enabled: true,
    },
  });

  const runLog = (options.logger ?? createEnvLogger()).child({ pipeline: "sft.dialogue", runId });
  runLog.info("sft.dialogue.start", { questions: questions.length, maxTurns, maxAttempts, concurrency });

  const runItemIdByQuestion = store.createRunItems(runId, questions.map((q) => q.id));

  let itemErrors = 0;
  const warmupGate = createWarmupGate();
  const warmupEnabled = concurrency > 1;

  async function callTrackedRole<TInput, TOutput>(params: {
    role: CompiledRole<TInput, TOutput>;
    dbRole: "answer" | "judge" | "followup";
    turnId: number;
    attemptId?: number;
    inputRefs: Record<string, unknown>;
    input: TInput;
    warmupKey: string;
    progressPrefix: string;
    roleLabel: string;
    callOptions?: PiCallOptions;
    workerSignal: AbortSignal;
  }): Promise<{ callId: number; rawText: string; parsed: TOutput; toolSteps: ToolStep[] }> {
    const callId = store.startModelCall({
      runId,
      role: params.dbRole,
      turnId: params.turnId,
      attemptId: params.attemptId ?? null,
      inputRefs: params.inputRefs,
    });
    let lastRawOutput: string | undefined;
    try {
      const step = await warmupGate.run(
        params.warmupKey,
        warmupEnabled,
        () => runWithRetry({
          usageRef: [runId, params.turnId, callId],
          maxAttempts: callMaxAttempts,
          delayMs: callRetryDelayMs,
          signal: params.workerSignal,
          onRetry: (attempt, max, error, nextDelayMs) => {
            const delayText = nextDelayMs % 1000 === 0 ? `${nextDelayMs / 1000}s` : `${nextDelayMs}ms`;
            runLog.warn("sft.dialogue.retry", {
              callId,
              role: params.dbRole,
              attempt,
              max,
              nextDelayMs,
              error: publicErrorMessage(error),
            });
            options.onProgress?.(
              `${params.progressPrefix} ${params.roleLabel} 调用失败（第 ${attempt}/${max} 次），${delayText} 后重试：${publicErrorMessage(error)}`,
            );
          },
          run: async () => {
            lastRawOutput = undefined;
            const res = await callRole(client, params.role, params.input, {
              ...params.callOptions,
              signal: params.workerSignal,
              logger: runLog.child({ callId, role: params.dbRole }),
              onToolAttempt: (attempt) => store.recordToolAttemptAudit(callId, attempt),
            });
            lastRawOutput = res.text;
            try {
              const parsed = params.role.parse(res.text, params.input);
              return { rawText: res.text, parsed, toolSteps: res.toolSteps };
            } catch (err) {
              throw toPublicError(err, "model_output_invalid");
            }
          },
        }),
        params.workerSignal,
      );
      return { callId, ...step };
    } catch (error) {
      const publicMsg = publicErrorMessage(error);
      const finalMsg = callMaxAttempts > 1 ? `重试 ${callMaxAttempts} 次后仍失败：${publicMsg}` : publicMsg;
      store.failModelCall(callId, finalMsg, { outputText: lastRawOutput ?? null });
      throw error;
    }
  }

  const scheduledQuestions = concurrency > 1
    ? interleaveByKey(questions, (q) => q.materialId, { weightOf: (q) => q.materialContent.length })
    : questions;

  try {
    await runConcurrentPool(
      scheduledQuestions,
      concurrency,
      async (item, _index, workerSignal) => {
        throwIfAborted(workerSignal);
        const runItemId = runItemIdByQuestion.get(item.id)!;

        const historyMessages: TrainingMessage[] = [];
        const historyRefs: Array<{ turn_id: number; attempt_id: number }> = [];
        let currentUserContent = item.question;

        for (let turnNo = 1; turnNo <= maxTurns; turnNo++) {
          throwIfAborted(workerSignal);
          const {turnId, firstAttempt} = store.transaction(() => {
            if (turnNo === 1) store.startRunItem(runItemId);
            const turnId = store.createTurn({runItemId, turnNo,
              ...(turnNo > 1 ? {userContent:currentUserContent} : {})});
            return {turnId, firstAttempt:store.startAttempt({turnId, attemptNo:1})};
          });

          let previousAttemptId: number | undefined;
          let previousAnswer: string | undefined;
          let previousFeedback: string | undefined;
          let turnPassedAttemptId: number | undefined;
          let turnPassedAnswer = "";
          let turnFailed = false;

          for (let attemptNo = 1; attemptNo <= maxAttempts; attemptNo++) {
            throwIfAborted(workerSignal);
            const attemptTag = `[q${item.id}:t${turnNo}/${maxTurns}:a${attemptNo}/${maxAttempts}]`;
            const attemptId = attemptNo === 1 ? firstAttempt : store.startAttempt({ turnId, attemptNo });

            const answerInputRefs: Record<string, unknown> = {
              material: { material_id: item.materialId, field: "content" },
              question: turnNo === 1
                ? { question_id: item.id, field: "question" }
                : { turn_id: turnId, field: "user_content" },
              ...(historyRefs.length > 0 ? { history: [...historyRefs] } : {}),
              ...(previousAttemptId !== undefined
                ? {
                    previousAnswer: { attempt_id: previousAttemptId, field: "answer" },
                    feedback: { attempt_id: previousAttemptId, field: "feedback" },
                  }
                : {}),
            };

            const answerContext: SftAnswerContext = {
              material: item.materialContent,
              history: [...historyMessages],
              question: currentUserContent,
              ...(previousAnswer !== undefined && previousFeedback !== undefined
                ? { previousAnswer, feedback: previousFeedback }
                : {}),
              ...(options.skills?.answer?.body ? { skill: options.skills.answer.body } : {}),
              questionMode: item.questionMode,
              ...(item.taskSpec ? { taskSpec: item.taskSpec } : {}),
            };

            const maxToolRounds = computeSftAnswerMaxToolRounds(answerContext, answerTools);
            const answerCallOptions: PiCallOptions = {
              ...options.roleCallOptions?.answer,
              ...(maxToolRounds > 0 && answerTools
                ? {
                    maxToolRounds,
                    tools: (hooks) => buildSftAnswerTools(answerContext, answerTools, hooks),
                  }
                : {}),
            };

            let answerText: string;
            let answerToolSteps: ToolStep[];
            try {
              const answerStep = await callTrackedRole({
                role: boundAnswer,
                dbRole: "answer",
                turnId,
                attemptId,
                inputRefs: answerInputRefs,
                input: answerContext,
                warmupKey: `${item.materialId}:answer`,
                progressPrefix: attemptTag,
                roleLabel: "answer",
                callOptions: answerCallOptions,
                workerSignal,
              });
              answerText = answerStep.parsed;
              answerToolSteps = answerStep.toolSteps;
              store.commitAnswer(answerStep.callId, answerStep.rawText, attemptId, answerText, answerToolSteps);
            } catch (error) {
              const msg = publicErrorMessage(error);
              store.failDialogueAttempt(runItemId, turnId, attemptId, msg);
              rethrowIfAborted(error, workerSignal);
              itemErrors++;
              turnFailed = true;
              runLog.error("sft.dialogue.answer_error", { questionId: item.id, turnNo, attemptNo, error: msg });
              options.onProgress?.(`${attemptTag} answer error${callMaxAttempts > 1 ? "（已丢弃本题）" : ""}: ${msg}`);
              break;
            }

            const judgeInputRefs: Record<string, unknown> = {
              material: { material_id: item.materialId, field: "content" },
              question: turnNo === 1
                ? { question_id: item.id, field: "question" }
                : { turn_id: turnId, field: "user_content" },
              answer: { attempt_id: attemptId, field: "answer" },
              ...(historyRefs.length > 0 ? { history: [...historyRefs] } : {}),
            };

            try {
              const judgeStep = await callTrackedRole({
                role: boundJudge,
                dbRole: "judge",
                turnId,
                attemptId,
                inputRefs: judgeInputRefs,
                input: {
                  material: item.materialContent,
                  history: [...historyMessages],
                  question: currentUserContent,
                  answer: answerText,
                  ...(options.skills?.judge?.body ? { skill: options.skills.judge.body } : {}),
                  questionMode: item.questionMode,
                  ...(item.taskSpec ? { taskSpec: item.taskSpec } : {}),
                  ...(answerToolSteps.length > 0 ? { toolSteps: answerToolSteps } : {}),
                },
                warmupKey: `${item.materialId}:judge`,
                progressPrefix: attemptTag,
                roleLabel: "judge",
                callOptions: options.roleCallOptions?.judge,
                workerSignal,
              });
              const review = judgeStep.parsed;
              const isFinalTurn = turnNo === maxTurns;
              const exhaustedBudget = review.decision === "revise" && attemptNo === maxAttempts;
              store.commitJudgeOutcome({
                runItemId,
                turnId,
                attemptId,
                judgeCallId: judgeStep.callId,
                judgeOutputText: judgeStep.rawText,
                review,
                isFinalTurn,
                turnNo,
                exhaustedBudget,
              });

              if (review.decision === "pass") {
                turnPassedAttemptId = attemptId;
                turnPassedAnswer = answerText;
                runLog.info("sft.dialogue.turn_pass", { questionId: item.id, turnNo, attemptNo, isFinalTurn });
                options.onProgress?.(`${attemptTag} pass${isFinalTurn ? " -> finalized" : ""}`);
                break;
              }

              runLog.debug("sft.dialogue.turn_decision", {
                questionId: item.id,
                turnNo,
                attemptNo,
                decision: review.decision,
                exhaustedBudget,
              });
              options.onProgress?.(
                `${attemptTag} ${review.decision}${exhaustedBudget ? " (maxAttempts reached)" : ""}${review.feedback ? `: ${review.feedback}` : ""}`,
              );
              if (review.decision === "drop" || exhaustedBudget) {
                break;
              }
              previousAttemptId = attemptId;
              previousAnswer = answerText;
              previousFeedback = review.feedback;
            } catch (error) {
              const msg = publicErrorMessage(error);
              store.failDialogueAttempt(runItemId, turnId, attemptId, msg);
              rethrowIfAborted(error, workerSignal);
              itemErrors++;
              turnFailed = true;
              runLog.error("sft.dialogue.judge_error", { questionId: item.id, turnNo, attemptNo, error: msg });
              options.onProgress?.(`${attemptTag} judge error${callMaxAttempts > 1 ? "（已丢弃本题）" : ""}: ${msg}`);
              break;
            }
          }

          if (turnFailed || turnPassedAttemptId === undefined) {
            break;
          }

          historyMessages.push(
            { role: "user", content: currentUserContent },
            { role: "assistant", content: turnPassedAnswer },
          );
          historyRefs.push({ turn_id: turnId, attempt_id: turnPassedAttemptId });

          if (turnNo < maxTurns && boundFollowup) {
            const turnTag = `[q${item.id}:t${turnNo}/${maxTurns}]`;
            const followupInputRefs: Record<string, unknown> = {
              material: { material_id: item.materialId, field: "content" },
              history: [...historyRefs],
            };
            try {
              const followupStep = await callTrackedRole({
                role: boundFollowup,
                dbRole: "followup",
                turnId,
                inputRefs: followupInputRefs,
                input: {
                  material: item.materialContent,
                  history: [...historyMessages],
                  ...(options.skills?.followup?.body ? { skill: options.skills.followup.body } : {}),
                },
                warmupKey: `${item.materialId}:followup`,
                progressPrefix: turnTag,
                roleLabel: "followup",
                callOptions: options.roleCallOptions?.followup,
                workerSignal,
              });
              store.finishModelCall(followupStep.callId, followupStep.rawText);
              if (followupStep.parsed.action === "stop") {
                store.finalizePassedRunItem(runItemId, turnNo);
                runLog.info("sft.dialogue.followup_stop", { questionId: item.id, turns: turnNo });
                options.onProgress?.(`${turnTag} followup stop -> finalized (${turnNo} turns)`);
                break;
              }
              currentUserContent = followupStep.parsed.user;
            } catch (error) {
              const msg = publicErrorMessage(error);
              store.finishRunItemNonPass(runItemId, "error", { error: msg });
              rethrowIfAborted(error, workerSignal);
              itemErrors++;
              runLog.error("sft.dialogue.followup_error", { questionId: item.id, turnNo, error: msg });
              options.onProgress?.(`${turnTag} followup error${callMaxAttempts > 1 ? "（已丢弃本题）" : ""}: ${msg}`);
              break;
            }
          }
        }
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

  const summary: RunDialogueBatchSummary = {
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
  runLog.info("sft.dialogue.done", { results: summary.results, errors: summary.errors });
  return summary;
}
