import type { PiClient } from "../engine/index.js";
import { combineSignals, rethrowIfAborted, throwIfAborted } from "../shared/cancellation.js";
import { runConcurrentPool } from "../shared/concurrency.js";
import { publicErrorMessage, toPublicError } from "../shared/public-error.js";
import {
  DEFAULT_CALL_MAX_ATTEMPTS,
  DEFAULT_CALL_RETRY_DELAY_MS,
  runWithRetry,
  validateCallMaxAttempts,
  validateCallRetryDelayMs,
} from "../shared/retry.js";
import { nonEmpty, validateConcurrency } from "../shared/schema.js";
import { extractSuiteDialogueTurns } from "./eval-runner.js";
import { EvaluationSpecError, readEvaluationSpec } from "./evaluation-spec.js";
import { scoreGradedTurn } from "./grader-core.js";
import { parseGradeResult } from "./probe-schema.js";
import { EvalStore, type SuiteItemRecord, type SuiteRubricEntry } from "./store/index.js";
import { batchSpecHash, type BatchRunnerBehavior } from "./batch-spec.js";
import { findSkillBody, type EvalSkillSnapshot } from "./assets.js";

function getTurnRubric(item: SuiteItemRecord, turnNo: number): SuiteRubricEntry {
  const entry = item.rubrics.find((r) => r.turnNo === turnNo) ?? item.rubrics[turnNo - 1];
  if (!entry || !entry.rubric) {
    throw new Error(`套卷条目 ${item.itemKey} Turn ${turnNo} 缺少评分卡`);
  }
  return entry;
}

function extractPriorHistory(
  input: Record<string, unknown>,
): Array<{ role: "user" | "assistant"; content: string }> {
  const rawMessages = input.messages;
  if (!Array.isArray(rawMessages)) return [];
  const nonSystem = rawMessages.filter(
    (m): m is { role: "user" | "assistant"; content: string } =>
      typeof m === "object" &&
      m !== null &&
      ((m as { role?: unknown }).role === "user" || (m as { role?: unknown }).role === "assistant") &&
      typeof (m as { content?: unknown }).content === "string",
  );
  return nonSystem.length > 1 ? nonSystem.slice(0, -1) : [];
}

export interface GradeEvalRunOptions {
  evalStore: EvalStore;
  evalRunId: number;
  graderPrompt: string;
  graderClient: PiClient;
  graderModelId: string;
  allowSameModel?: boolean;
  regrade?: boolean;
  resumeGradeBatchId?: number;
  abandonGradeBatchId?: number;
  graderBehavior?: BatchRunnerBehavior;
  skills?: EvalSkillSnapshot[];
  concurrency?: number;
  callMaxAttempts?: number;
  callRetryDelayMs?: number;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export interface GradeEvalRunSummary {
  evalRunId: number;
  suiteName: string;
  candidate: string;
  candidateModel: string;
  graderModelId: string | null;
  sameModelNotice: boolean;
  totalPredictions: number;
  gradedTurns: number;
  skippedAlreadyGraded: number;
  skippedErroredPredictions: number;
  errors: number;
  meanTurnScore: number | null;
  turnBehaviorPassRate: number | null;
  totalGraderCalls: number;
  batchId: number | null;
  status: string;
  remaining: number;
  publishedBatchId: number | null;
}

/**
 * Grades all valid candidate predictions of an `eval_run` against frozen suite rubrics
 * using holistic scoring with the behavior/hallucination safety cap (40).
 */
export async function gradeEvalRun(options: GradeEvalRunOptions): Promise<GradeEvalRunSummary> {
  const { evalStore, evalRunId, graderClient } = options;
  const graderPrompt = nonEmpty(options.graderPrompt, "eval-grader 系统提示词");
  const graderModelId = nonEmpty(options.graderModelId, "批卷模型名称");
  const concurrency = validateConcurrency(options.concurrency ?? 4);
  const callMaxAttempts = validateCallMaxAttempts(options.callMaxAttempts ?? DEFAULT_CALL_MAX_ATTEMPTS);
  const callRetryDelayMs = validateCallRetryDelayMs(options.callRetryDelayMs ?? DEFAULT_CALL_RETRY_DELAY_MS);

  const evalRun = evalStore.getEvalRun(evalRunId);
  if (!evalRun) {
    throw new Error(`未找到评测运行：eval_run #${evalRunId}`);
  }

  const spec = readEvaluationSpec(evalRun);
  if (!spec) throw new EvaluationSpecError("legacy_spec_incomplete", "旧运行缺少完整评测规格，保留只读");
  const suite = evalStore.getSuite(evalRun.suiteName);
  if (!suite || suite.id !== spec.suiteId || suite.sha256 !== spec.suiteSha256 || evalRun.model !== spec.modelId ||
    evalRun.candidate !== spec.candidate || evalRun.historyMode !== spec.historyMode || evalRun.systemPrompt !== spec.systemPrompt) {
    throw new EvaluationSpecError("evaluation_spec_invalid", "运行或套卷与评测规格身份不一致");
  }
  const signal = combineSignals(evalStore.signal, options.signal);
  throwIfAborted(signal);

  const sameModelNotice = graderModelId.trim().toLowerCase() === spec.modelId.trim().toLowerCase();
  if (sameModelNotice && !options.allowSameModel && evalStore.listEvalPredictions(evalRunId).some((prediction) =>
    prediction.error === null && prediction.outputText !== null && prediction.outputText.trim().length > 0)) {
    throw new Error(
      `批卷守卫拦截：批卷模型（${graderModelId}）与被测候选模型（${evalRun.model}）相同。` +
      `请通过 --grader-model / EVAL_LLM_MODEL 指定不同裁判模型；如仅作联调，请显式传入 --allow-same-model`,
    );
  }

  const suiteItems = evalStore.listSuiteItems(evalRun.suiteId);
  const itemById = new Map<number, SuiteItemRecord>();
  const turnsByItemId = new Map<number, ReturnType<typeof extractSuiteDialogueTurns>>();
  for (const item of suiteItems) {
    itemById.set(item.id, item);
    turnsByItemId.set(item.id, extractSuiteDialogueTurns(item));
  }

  const predictions = evalStore.listEvalPredictions(evalRunId);
  if (predictions.length === 0) {
    throw new Error(`eval_run #${evalRunId} 尚无候选模型预测记录`);
  }

  const validPredictions = predictions.filter((pred) => pred.error === null && pred.outputText !== null && pred.outputText.trim());
  const skippedErroredPredictions = predictions.length - validPredictions.length;
  const toGrade = [...validPredictions];
  let skippedAlreadyGraded = 0;

  const selectedItemIds = new Set(spec.itemIds);
  for (const itemId of selectedItemIds) {
    if (!itemById.has(itemId)) throw new EvaluationSpecError("evaluation_spec_invalid", `规格包含套卷外条目 #${itemId}`);
  }
  // Validate the entire dispatch set before any worker can contact a grader.
  for (const prediction of toGrade) {
    const item = itemById.get(prediction.suiteItemId);
    if (!item || !selectedItemIds.has(item.id) || !turnsByItemId.get(item.id)?.some((turn) => turn.turnNo === prediction.turnNo)) {
      throw new EvaluationSpecError("evaluation_spec_invalid", `预测 #${prediction.id} 不属于本次规格的套卷条目或对话轮`);
    }
    getTurnRubric(item, prediction.turnNo);
  }

  const gradingSpec: Record<string, unknown> = {
    version: 1, contractVersion: "holistic/v1", graderModelId, graderPrompt,
    ...(options.graderBehavior ? { graderBehavior: options.graderBehavior } : {}),
    skills: options.skills ?? [],
  };
  const specHash = batchSpecHash(gradingSpec);
  const targetIds = validPredictions.map((pred) => pred.id);
  const inputHash = evalStore.getBatchInputHash("grading", evalRunId, targetIds);
  if (options.resumeGradeBatchId !== undefined && options.abandonGradeBatchId !== undefined) {
    throw new Error("batch_config_conflict: 续跑与放弃批次不能同时指定");
  }
  if (options.abandonGradeBatchId !== undefined) {
    const abandoned = evalStore.getBatch(options.abandonGradeBatchId);
    if (!abandoned || abandoned.kind !== "grading" || abandoned.objectId !== evalRunId) {
      throw new Error("batch_config_conflict: 放弃的批次不属于本次评测");
    }
    evalStore.abandonBatch(abandoned.id);
  }
  const state = evalStore.getBatchState("grading", evalRunId);
  let batch = options.resumeGradeBatchId === undefined ? undefined : evalStore.getBatch(options.resumeGradeBatchId);
  if (options.resumeGradeBatchId !== undefined && (!batch || batch.kind !== "grading" || batch.objectId !== evalRunId)) {
    throw new Error("batch_config_conflict: 恢复的批次不属于本次评测");
  }
  if (batch) {
    batch = evalStore.resumeBatch(batch.id, { specHash, inputHash });
  } else if (state.pending) {
    batch = evalStore.resumeBatch(state.pending.id, { specHash, inputHash });
  } else if (!options.regrade && state.published && state.published.inputHash === inputHash) {
    batch = state.published;
  } else if (targetIds.length > 0) {
    batch = evalStore.beginBatch({ kind: "grading", objectId: evalRunId, spec: gradingSpec, specHash, inputHash, targetIds });
  }
  const checkpoints = batch ? evalStore.listBatchResults(batch.id) : [];
  const existingScoredPredIds = new Set(checkpoints.filter((r) => r.stage === "score" &&
    typeof r.data.score === "number").map((r) => r.targetId));
  skippedAlreadyGraded = existingScoredPredIds.size;
  const dispatch = toGrade.filter((pred) => !existingScoredPredIds.has(pred.id));
  const runRef = `eval_run:${evalRunId}`;
  let newlyGraded = 0;
  let errors = 0;

  try {
    await runConcurrentPool(dispatch, concurrency, async (pred, idx, workerSignal) => {
      throwIfAborted(workerSignal);
      const item = itemById.get(pred.suiteItemId);
      if (!item) {
        errors++;
        options.onProgress?.(`[grade ${idx + 1}/${toGrade.length}] 缺少 suite_item #${pred.suiteItemId}`);
        return;
      }
      const turns = turnsByItemId.get(item.id)!;
      const turn = turns.find((t) => t.turnNo === pred.turnNo);
      if (!turn) {
        errors++;
        options.onProgress?.(`[grade ${idx + 1}/${toGrade.length}] ${item.itemKey} 缺少 Turn ${pred.turnNo}`);
        return;
      }

      const rubricEntry = getTurnRubric(item, pred.turnNo);
      const history = extractPriorHistory(pred.input);
      const tag = `[${idx + 1}/${toGrade.length} ${item.itemKey}:t${pred.turnNo}]`;

      const graderSkill = findSkillBody(options.skills, "eval-grader");
      const gradeInput: Record<string, unknown> = {
        question: turn.user,
        ...(history.length > 0 ? { history } : {}),
        probeType: item.probeType,
        expectedBehavior: rubricEntry.expectedBehavior,
        ...(rubricEntry.tactic ? { tactic: rubricEntry.tactic } : {}),
        rubric: rubricEntry.rubric,
        referenceAnswer: turn.referenceAnswer,
        candidateAnswer: pred.outputText!,
        ...(graderSkill ? { skill: graderSkill } : {}),
      };

      let recovered = checkpoints.find((row) => row.targetId === pred.id && row.stage === "score" && row.raw !== null && !row.data.invalid);
      try {
        // Validate an interrupted raw checkpoint before spending a fresh call attempt.
        if (recovered) {
          try { parseGradeResult(recovered.raw!, rubricEntry.rubric); }
          catch (error) {
            evalStore.saveBatchResult({ batchId: batch!.id, targetId: pred.id, stage: "score", data: { invalid: true },
              callId: recovered.callId, raw: recovered.raw });
            if (recovered.callId !== null) evalStore.finishCall(recovered.callId, { output: recovered.raw!, error: publicErrorMessage(toPublicError(error, "model_output_invalid")) });
            recovered = undefined;
          }
        }
        const graded = await runWithRetry({
          maxAttempts: callMaxAttempts,
          delayMs: callRetryDelayMs,
          signal: workerSignal,
          onRetry: (attempt, max, error) => {
            options.onProgress?.(`${tag} 重试 ${attempt}/${max}：${publicErrorMessage(error)}`);
          },
          run: async () => {
            const prior = recovered;
            recovered = undefined;
            const callId = prior?.callId ?? evalStore.startCall({
              runRef,
              role: "eval_grader",
              model: graderModelId,
              inputRefs: {
                batch_id: batch!.id,
                prediction_id: pred.id,
                suite_item_id: item.id,
                item_key: item.itemKey,
                turn_no: pred.turnNo,
              },
            });
            let rawOutput: string | undefined;
            try {
              rawOutput = prior?.raw ?? (await graderClient.execute({
                signal: workerSignal,
                roleId: "eval.eval_grader",
                systemPrompt: graderPrompt,
                input: gradeInput,
              })).text;
              throwIfAborted(workerSignal);
              if (!prior) evalStore.saveBatchResult({ batchId: batch!.id, targetId: pred.id, stage: "score", data: {}, callId, raw: rawOutput });
              let judgement: ReturnType<typeof parseGradeResult>;
              try {
                judgement = parseGradeResult(rawOutput, rubricEntry.rubric);
              } catch (error) {
                evalStore.saveBatchResult({ batchId: batch!.id, targetId: pred.id, stage: "score", data: { invalid: true }, callId, raw: rawOutput });
                throw toPublicError(error, "model_output_invalid");
              }
              return { callId, judgement, rawOutput };
            } catch (error) {
              evalStore.finishCall(callId, { output: rawOutput, error: publicErrorMessage(error) });
              throw toPublicError(error);
            }
          },
        });

        throwIfAborted(workerSignal);
        const scored = scoreGradedTurn(graded.judgement, rubricEntry.rubric);
        evalStore.saveBatchResult({
          batchId: batch!.id, targetId: pred.id, stage: "score", callId: graded.callId, raw: graded.rawOutput, data: {
            predictionId: pred.id,
            graderModel: graderModelId,
            behaviorOk: scored.behaviorOk,
            stance: scored.stance,
            keyPointCoverage: scored.keyPointCoverage,
            forbiddenHits: scored.forbiddenHits,
            hallucinationHits: scored.hallucinationHits,
            failureSignalHits: scored.failureSignalHits,
            style: scored.style,
            score: scored.finalScore,
            detail: {
              probeType: item.probeType,
              expectedBehavior: rubricEntry.expectedBehavior,
              tactic: rubricEntry.tactic,
              sameModelNotice,
              judgement: graded.judgement,
              scored,
            },
            callId: graded.callId,
          }
        });
        newlyGraded++;
        options.onProgress?.(`${tag} -> score=${scored.finalScore}, behaviorOk=${scored.behaviorOk}`);
      } catch (error) {
        rethrowIfAborted(error, workerSignal);
        errors++;
        options.onProgress?.(`${tag} 批卷失败：${publicErrorMessage(error)}`);
      }
    }, { signal });
    if (batch && batch.status !== "completed") {
      throwIfAborted(signal);
      if (errors > 0) evalStore.failBatch(batch.id, "failed", `批卷尚有 ${errors} 项失败`);
      else evalStore.publishBatch(batch.id);
    }
  } catch (error) {
    if (batch && batch.status !== "completed") evalStore.failBatch(batch.id, signal?.aborted ? "interrupted" : "failed", publicErrorMessage(error));
    throw error;
  }

  const finalState = evalStore.getBatchState("grading", evalRunId);
  const allScores = finalState.published ? evalStore.listEvalScores(evalRunId) : [];
  const meanTurnScore =
    allScores.length > 0
      ? Number((allScores.reduce((s, x) => s + x.score, 0) / allScores.length).toFixed(2))
      : null;
  const turnBehaviorPassRate =
    allScores.length > 0
      ? Number((allScores.filter((x) => x.behaviorOk).length / allScores.length).toFixed(4))
      : null;

  return {
    evalRunId,
    suiteName: evalRun.suiteName,
    candidate: evalRun.candidate,
    candidateModel: evalRun.model,
    graderModelId: batch ? String(batch.spec.graderModelId) : null,
    sameModelNotice: batch ? String(batch.spec.graderModelId) === evalRun.model : sameModelNotice,
    totalPredictions: predictions.length,
    gradedTurns: newlyGraded,
    skippedAlreadyGraded,
    skippedErroredPredictions,
    errors,
    meanTurnScore,
    turnBehaviorPassRate,
    totalGraderCalls: evalStore.countAgentCalls(runRef, "eval_grader"),
    batchId: batch?.id ?? null,
    status: batch ? evalStore.getBatch(batch.id)!.status : "unavailable",
    remaining: batch ? batch.targetIds.length - evalStore.listBatchResults(batch.id).filter((r) => r.stage === "score" && typeof r.data.score === "number").length : 0,
    publishedBatchId: finalState.published?.id ?? null,
  };
}
