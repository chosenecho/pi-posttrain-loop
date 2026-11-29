import { createPiRunner, readEvalPiConfig, readPiConfig } from "../shared/pi-runner.js";
import type { RoleRunner } from "../shared/types.js";
import { restoreBatchPiConfig, snapshotBatchRunnerBehavior, type BatchRunnerBehavior } from "./batch-spec.js";
import { runProbeCalibration } from "./calibrate.js";
import { loadCalibrationPromptBundle, type CalibrationPrompts, type EvalSkillSnapshot } from "./eval-prompts.js";
import { EvalStore, type ProbeRecord } from "./store/index.js";

interface CalibrationWorkflowOptions {
  resumeCalibrationBatchId?: number;
  abandonCalibrationBatchId?: number;
  recalibrate?: boolean;
  bareModel?: string;
  graderModel?: string;
  promptsDir?: string;
  skillsDir?: string;
  runBareModel?: RoleRunner;
  runGrader?: RoleRunner;
  modelId?: string;
  environment?: NodeJS.ProcessEnv;
  concurrency?: number;
  callMaxAttempts?: number;
  callRetryDelayMs?: number;
  onProgress?: (message: string) => void;
}

/** Reconstruct persisted model behavior before creating either calibration runner. */
export async function calibrateWorkflowProbes(
  store: EvalStore, probes: ProbeRecord[], options: CalibrationWorkflowOptions, signal?: AbortSignal,
) {
  if (options.resumeCalibrationBatchId !== undefined && options.abandonCalibrationBatchId !== undefined) {
    throw new Error("calibration_spec_conflict: 续跑与放弃互斥");
  }
  const operationId = options.resumeCalibrationBatchId ?? options.abandonCalibrationBatchId;
  const operation = operationId === undefined ? undefined : store.getBatch(operationId);
  if (operationId !== undefined && (!operation || operation.kind !== "calibration" || probes.length !== 1 || probes[0].id !== operation.objectId)) {
    throw new Error("calibration_spec_conflict: 标定批次不属于所选考题");
  }
  const stored = options.resumeCalibrationBatchId !== undefined ? operation : operation && !options.recalibrate
    ? store.getBatchState("calibration", operation.objectId).published ?? undefined : undefined;
  const spec = stored?.spec;
  const behaviors = (spec?.runnerBehaviors ?? {}) as { bare?: BatchRunnerBehavior; grader?: BatchRunnerBehavior };
  const bundle = spec ? { prompts: spec.prompts as unknown as CalibrationPrompts, skills: spec.skills as EvalSkillSnapshot[] }
    : await loadCalibrationPromptBundle({ promptsDir: options.promptsDir, skillsDir: options.skillsDir });
  const bareModelId = spec ? String(spec.bareModelId) : options.bareModel;
  const graderModelId = spec ? String(spec.graderModelId) : options.graderModel;
  if (spec && ((options.bareModel !== undefined && options.bareModel !== bareModelId) ||
    (options.graderModel !== undefined && options.graderModel !== graderModelId))) {
    throw new Error("calibration_spec_conflict: 显式模型与保存的标定规格不同");
  }
  if (stored && (options.promptsDir !== undefined || options.skillsDir !== undefined)) {
    throw new Error("calibration_spec_conflict: 显式续跑使用保存的提示词和 Skill，请省略目录覆盖");
  }
  const environment = options.environment ?? process.env;
  const complete = stored?.status === "completed";
  const barePi = options.runBareModel || complete ? undefined
    : behaviors.bare ? restoreBatchPiConfig(behaviors.bare, "bare", environment)
      : spec ? undefined : readPiConfig({ ...environment, ...(bareModelId ? { LLM_MODEL: bareModelId } : {}) });
  const graderPi = options.runGrader || complete ? undefined
    : behaviors.grader ? restoreBatchPiConfig(behaviors.grader, "grader", environment)
      : spec ? undefined : readEvalPiConfig({ ...environment, ...(graderModelId ? { EVAL_LLM_MODEL: graderModelId } : {}) });
  const missingRunner: RoleRunner = async () => { throw new Error("batch_spec_incomplete: 注入的历史 adapter 须由调用者提供"); };
  return runProbeCalibration({
    evalStore: store, probes, prompts: bundle.prompts, skills: bundle.skills,
    bareModelId: bareModelId ?? barePi?.modelId ?? options.modelId ?? "bare-model",
    graderModelId: graderModelId ?? graderPi?.modelId ?? options.modelId ?? "grader-model",
    runBareModel: options.runBareModel ?? (barePi ? createPiRunner(barePi) : missingRunner),
    runGrader: options.runGrader ?? (graderPi ? createPiRunner(graderPi) : missingRunner),
    runnerBehaviors: {
      bare: behaviors.bare ?? (barePi ? snapshotBatchRunnerBehavior(barePi) : undefined),
      grader: behaviors.grader ?? (graderPi ? snapshotBatchRunnerBehavior(graderPi) : undefined)
    },
    resumeCalibrationBatchId: options.resumeCalibrationBatchId, abandonCalibrationBatchId: options.abandonCalibrationBatchId,
    recalibrate: options.recalibrate, concurrency: options.concurrency, callMaxAttempts: options.callMaxAttempts,
    callRetryDelayMs: options.callRetryDelayMs, signal, onProgress: options.onProgress,
  });
}
