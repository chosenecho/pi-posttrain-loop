import type { PiClient } from "../engine/index.js";
import { combineSignals, rethrowIfAborted, throwIfAborted } from "../shared/cancellation.js";
import { createWarmupGate, interleaveByKey, runConcurrentPool } from "../shared/concurrency.js";
import { publicErrorMessage, toPublicError } from "../shared/public-error.js";
import {
  DEFAULT_CALL_MAX_ATTEMPTS,
  DEFAULT_CALL_RETRY_DELAY_MS,
  runWithRetry,
  validateCallMaxAttempts,
  validateCallRetryDelayMs,
} from "../shared/retry.js";
import { nonEmpty, validateConcurrency } from "../shared/schema.js";
import { batchSpecHash, type BatchRunnerBehavior } from "./batch-spec.js";
import { findSkillBody, type CalibrationPrompts, type EvalSkillSnapshot } from "./assets.js";
import { classifyProbeDifficulty, scoreGradedTurn, type ScoredTurn } from "./grader-core.js";
import { parseGradeResult } from "./probe-schema.js";
import { EvalStore, type DifficultyLevel, type ProbeRecord } from "./store/index.js";
export interface RunProbeCalibrationOptions {
  evalStore: EvalStore;
  probes: ProbeRecord[];
  prompts: CalibrationPrompts;
  skills: EvalSkillSnapshot[];
  bareModelId: string;
  graderModelId: string;
  bareClient: PiClient;
  graderClient: PiClient;
  runnerBehaviors?: {
    bare?: BatchRunnerBehavior;
    grader?: BatchRunnerBehavior;
  };
  resumeCalibrationBatchId?: number;
  abandonCalibrationBatchId?: number;
  recalibrate?: boolean;
  concurrency?: number;
  callMaxAttempts?: number;
  callRetryDelayMs?: number;
  configSnapshot?: Record<string, unknown>;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}
export interface CalibrationBatchSummary {
  probeId: number;
  batchId: number;
  status: string;
  reused: number;
  remaining: number;
  publishedBatchId: number | null;
}
export interface RunProbeCalibrationSummary {
  runId: number;
  totalProbes: number;
  calibrated: number;
  skippedExisting: number;
  errors: number;
  byDifficulty: Record<DifficultyLevel, number>;
  easyRatio: number;
  meanBareScore: number;
  totalAgentCalls: number;
  batches: CalibrationBatchSummary[];
  reused: number;
  remaining: number;
}
/** Each probe owns one immutable calibration batch; only a complete batch publishes difficulty. */
export async function runProbeCalibration(options: RunProbeCalibrationOptions): Promise<RunProbeCalibrationSummary> {
  const { evalStore, probes } = options;
  const concurrency = validateConcurrency(options.concurrency ?? 4);
  const callMaxAttempts = validateCallMaxAttempts(options.callMaxAttempts ?? DEFAULT_CALL_MAX_ATTEMPTS);
  const callRetryDelayMs = validateCallRetryDelayMs(options.callRetryDelayMs ?? DEFAULT_CALL_RETRY_DELAY_MS);
  const signal = combineSignals(evalStore.signal, options.signal);
  throwIfAborted(signal);
  evalStore.ensureRecovered();
  if (options.resumeCalibrationBatchId !== undefined && options.abandonCalibrationBatchId !== undefined)
    throw new Error("calibration_spec_conflict: resume 与 abandon 互斥");
  for (const id of [options.resumeCalibrationBatchId, options.abandonCalibrationBatchId]) {
    if (id === undefined)
      continue;
    const batch = evalStore.getBatch(id);
    if (!batch || batch.kind !== "calibration" || !probes.some((probe) => probe.id === batch.objectId))
      throw new Error("calibration_spec_conflict: 批次不属于所选 probe");
  }
  if (options.abandonCalibrationBatchId !== undefined)
    evalStore.abandonBatch(options.abandonCalibrationBatchId);
  const plans = probes.map((probe) => {
    const turns = evalStore.listProbeTurns(probe.id);
    const targetIds = turns.map((turn) => turn.turnNo);
    if (turns.length !== probe.targetTurns || turns.some((turn, index) => turn.turnNo !== index + 1))
      throw new Error(`calibration_incomplete: probe #${probe.id} 缺少参考对话轮`);
    const state = evalStore.getBatchState("calibration", probe.id);
    const spec: Record<string, unknown> = {
      contractVersion: 1,
      bareModelId: options.bareModelId,
      graderModelId: options.graderModelId,
      prompts: options.prompts,
      skills: options.skills,
      runnerBehaviors: options.runnerBehaviors ?? {}
    };
    const specHash = batchSpecHash(spec);
    const inputHash = evalStore.getBatchInputHash("calibration", probe.id, targetIds);
    const explicit = options.resumeCalibrationBatchId !== undefined ? evalStore.getBatch(options.resumeCalibrationBatchId)! : undefined;
    if (explicit && explicit.objectId !== probe.id)
      throw new Error("calibration_spec_conflict: 显式恢复只接受所属 probe");
    if (state.pending && !explicit && (state.pending.specHash !== specHash || state.pending.inputHash !== inputHash))
      throw new Error(`calibration_spec_conflict: pending batch #${state.pending.id}`);
    if (explicit && explicit.specHash !== specHash)
      throw new Error(`calibration_spec_conflict: batch #${explicit.id} 行为规格已改变`);
    if (explicit && explicit.inputHash !== inputHash)
      throw new Error(`calibration_spec_conflict: batch #${explicit.id} 输入已改变`);
    return {
      probe,
      turns,
      state,
      spec,
      specHash,
      inputHash,
      targetIds,
      explicit
    };
  });
  const runId = evalStore.createRun({
    kind: "calibrate",
    config: {
      ...(options.configSnapshot ?? {}),
      bareModelId: options.bareModelId,
      graderModelId: options.graderModelId,
      recalibrate: Boolean(options.recalibrate),
      concurrency
    },
    prompts: { ...options.prompts },
    skills: options.skills
  });
  const runRef = `calibrate:${runId}`;
  const warmup = createWarmupGate();
  let calibrated = 0, skippedExisting = 0, errors = 0;
  const byDifficulty: Record<DifficultyLevel, number> = {
    easy: 0,
    medium: 0,
    hard: 0
  };
  const scores: number[] = [], batches: CalibrationBatchSummary[] = [];
  const scheduledPlans = concurrency > 1
    ? interleaveByKey(plans, (plan) => plan.probe.sourceMaterialId)
    : plans;
  try {
    await runConcurrentPool(scheduledPlans, concurrency, async (plan, idx, workerSignal) => {
      const { probe, turns, state } = plan;
      const tag = `[calibrate ${idx + 1}/${probes.length} probe#${probe.id}]`;
      if (!plan.explicit && !state.pending && state.published && !options.recalibrate) {
        skippedExisting++;
        if (probe.difficulty)
          byDifficulty[probe.difficulty]++;
        return;
      }
      const batch = plan.explicit ?? state.pending ?? evalStore.beginBatch({
        kind: "calibration",
        objectId: probe.id,
        spec: plan.spec,
        specHash: plan.specHash,
        inputHash: plan.inputHash,
        targetIds: plan.targetIds
      });
      const summary: CalibrationBatchSummary = {
        probeId: probe.id,
        batchId: batch.id,
        status: batch.status,
        reused: 0,
        remaining: turns.length,
        publishedBatchId: state.published?.id ?? null
      };
      batches.push(summary);
      if (batch.status === "completed") {
        summary.remaining = 0;
        summary.reused = turns.length;
        skippedExisting++;
        if (probe.difficulty)
          byDifficulty[probe.difficulty]++;
        return;
      }
      evalStore.resumeBatch(batch.id, { specHash: plan.specHash, inputHash: plan.inputHash });
      const stored = batch.spec;
      const prompts = stored.prompts as unknown as CalibrationPrompts;
      const bareModelId = String(stored.bareModelId), graderModelId = String(stored.graderModelId);
      const checkpoints = evalStore.listBatchResults(batch.id);
      const turnScores: ScoredTurn[] = [];
      const history: Array<{
        role: "user" | "assistant";
        content: string;
      }> = [];
      try {
        for (const turn of turns) {
          throwIfAborted(workerSignal);
          const oldScore = checkpoints.find((entry) => entry.targetId === turn.turnNo && entry.stage === "score");
          if (oldScore && typeof oldScore.data.score === "number") {
            turnScores.push((oldScore.data.detail as {
              scored: ScoredTurn;
            }).scored);
            summary.reused++;
          }
          else {
            const call = async (stage: "bare" | "score", client: PiClient, input: Record<string, unknown>) => {
              const validate = (raw: string): void => {
                try {
                  if (stage === "bare")
                    nonEmpty(raw, "裸答模型输出");
                  else
                    parseGradeResult(raw, turn.rubric);
                }
                catch (error) {
                  throw toPublicError(error, "model_output_invalid");
                }
              };
              const existing = checkpoints.find((entry) => entry.targetId === turn.turnNo && entry.stage === stage);
              if (existing?.raw !== null && existing?.raw !== undefined && !existing.data.invalid) {
                try {
                  validate(existing.raw);
                  return { raw: existing.raw, callId: existing.callId };
                }
                catch (error) {
                  evalStore.saveBatchResult({
                    batchId: batch.id,
                    targetId: turn.turnNo,
                    stage,
                    data: { invalid: true },
                    callId: existing.callId,
                    raw: existing.raw
                  });
                  if (existing.callId !== null)
                    evalStore.finishCall(existing.callId, { output: existing.raw, error: publicErrorMessage(error) });
                }
              }
              const role = stage === "bare" ? "bare_answer" : "eval_grader";
              return warmup.run(role, true, () => runWithRetry({
                usageRef: [batch.id, probe.id, turn.turnNo],
                maxAttempts: callMaxAttempts,
                delayMs: callRetryDelayMs,
                signal: workerSignal,
                run: async () => {
                  const callId = evalStore.startCall({
                    runRef,
                    role,
                    model: stage === "bare" ? bareModelId : graderModelId,
                    inputRefs: {
                      probe_id: probe.id,
                      turn_no: turn.turnNo,
                      batch_id: batch.id
                    }
                  });
                  let raw: string | undefined;
                  try {
                    const res = await client.execute({
                      roleId: `eval.${role}`,
                      signal: workerSignal,
                      systemPrompt: stage === "bare" ? prompts.bareAnswer : prompts.evalGrader,
                      input
                    });
                    raw = res.text;
                    throwIfAborted(workerSignal);
                    // Commit the receipt before parsing, so a process restart can reuse valid output.
                    evalStore.saveBatchResult({
                      batchId: batch.id,
                      targetId: turn.turnNo,
                      stage,
                      data: {},
                      callId,
                      raw
                    });
                    try {
                      validate(raw);
                    }
                    catch (error) {
                      // An invalid receipt is retained for diagnosis but is never a reusable checkpoint.
                      evalStore.saveBatchResult({
                        batchId: batch.id,
                        targetId: turn.turnNo,
                        stage,
                        data: { invalid: true },
                        callId,
                        raw
                      });
                      throw error;
                    }
                    return { raw, callId };
                  }
                  catch (error) {
                    evalStore.finishCall(callId, { output: raw, error: publicErrorMessage(error) });
                    throw toPublicError(error);
                  }
                }
              }));
            };
            const bareCheckpoint = checkpoints.find((entry) => entry.targetId === turn.turnNo && entry.stage === "bare");
            const bare = bareCheckpoint && typeof bareCheckpoint.data.bareAnswer === "string"
              ? { raw: bareCheckpoint.data.bareAnswer, callId: bareCheckpoint.callId }
              : await call("bare", options.bareClient, {
                question: turn.userContent,
                ...(history.length ? { history } : {}),
              });
            const bareAnswer = nonEmpty(bare.raw, "裸答模型输出");
            evalStore.saveBatchResult({
              batchId: batch.id,
              targetId: turn.turnNo,
              stage: "bare",
              data: { bareAnswer },
              callId: bare.callId,
              raw: bare.raw
            });
            const graderSkill = findSkillBody(stored.skills as EvalSkillSnapshot[] | undefined, "eval-grader");
            const grade = await call("score", options.graderClient, {
              question: turn.userContent,
              ...(history.length ? { history } : {}),
              probeType: probe.probeType,
              expectedBehavior: turn.expectedBehavior,
              ...(turn.tactic ? { tactic: turn.tactic } : {}),
              rubric: turn.rubric,
              referenceAnswer: turn.referenceAnswer,
              candidateAnswer: bareAnswer,
              ...(graderSkill ? { skill: graderSkill } : {}),
            });
            let judgement: ReturnType<typeof parseGradeResult>;
            try {
              judgement = parseGradeResult(grade.raw, turn.rubric);
            }
            catch (error) {
              throw toPublicError(error, "model_output_invalid");
            }
            const scored = scoreGradedTurn(judgement, turn.rubric);
            evalStore.saveBatchResult({
              batchId: batch.id,
              targetId: turn.turnNo,
              stage: "score",
              callId: grade.callId,
              raw: grade.raw,
              data: {
                bareModel: bareModelId,
                graderModel: graderModelId,
                bareAnswer,
                behaviorOk: scored.behaviorOk,
                score: scored.finalScore,
                detail: {
                  probeType: probe.probeType,
                  expectedBehavior: turn.expectedBehavior,
                  tactic: turn.tactic,
                  judgement,
                  scored
                },
                bareCallId: bare.callId,
                graderCallId: grade.callId
              }
            });
            turnScores.push(scored);
          }
          summary.remaining--;
          history.push({ role: "user", content: turn.userContent }, { role: "assistant", content: turn.referenceAnswer });
        }
        throwIfAborted(workerSignal);
        const result = classifyProbeDifficulty(turnScores);
        evalStore.publishBatch(batch.id, { difficulty: result.difficulty });
        summary.status = "completed";
        summary.publishedBatchId = batch.id;
        calibrated++;
        byDifficulty[result.difficulty]++;
        scores.push(result.aggregateScore);
        options.onProgress?.(`${tag} -> ${result.difficulty} (bare=${result.aggregateScore})`);
      }
      catch (error) {
        // A reporting callback may fail after publication. The completed batch is immutable.
        if (summary.status === "completed") throw error;
        const status = workerSignal?.aborted ? "interrupted" : "failed";
        summary.status = status;
        evalStore.failBatch(batch.id, status, publicErrorMessage(error));
        rethrowIfAborted(error, workerSignal);
        errors++;
        options.onProgress?.(`${tag} batch #${batch.id}：${publicErrorMessage(error)}`);
      }
    }, { signal });
    evalStore.finishRun(runId, errors ? "failed" : "completed");
  }
  catch (error) {
    evalStore.finishRun(runId, "failed", publicErrorMessage(error));
    throw toPublicError(error);
  }
  const totalDone = byDifficulty.easy + byDifficulty.medium + byDifficulty.hard;
  return {
    runId,
    totalProbes: probes.length,
    calibrated,
    skippedExisting,
    errors,
    byDifficulty,
    easyRatio: totalDone ? Number((byDifficulty.easy / totalDone).toFixed(4)) : 0,
    meanBareScore: scores.length ? Number((scores.reduce((s, v) => s + v, 0) / scores.length).toFixed(2)) : 0,
    totalAgentCalls: evalStore.countAgentCalls(runRef),
    batches,
    reused: batches.reduce((s, b) => s + b.reused, 0),
    remaining: batches.reduce((s, b) => s + b.remaining, 0)
  };
}
