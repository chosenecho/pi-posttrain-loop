import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createPiClient, readEngineConfig, type PiClient } from "../engine/index.js";
import { combineSignals, throwIfAborted } from "../shared/cancellation.js";
import { writeOutputFile } from "../shared/cli-helpers.js";
import { DEFAULT_EVAL_DB } from "../shared/paths.js";
import {
  DEFAULT_CALL_MAX_ATTEMPTS,
  DEFAULT_CALL_RETRY_DELAY_MS,
  validateCallMaxAttempts,
  validateCallRetryDelayMs,
} from "../shared/retry.js";
import { nonEmpty, validateConcurrency } from "../shared/schema.js";
import { createSeededRng, shuffleInPlace } from "../shared/utils.js";
import {
  loadCalibrationAssets,
  loadEvalBuildAssets,
  resolveCandidateSystemPrompt,
  type CalibrationPrompts,
  type EvalSkillSnapshot,
} from "./assets.js";
import {
  readEvalEngineConfig,
  restoreBatchEngineConfig,
  snapshotBatchRunnerBehavior,
  type BatchRunnerBehavior,
} from "./batch-spec.js";
import { runProbeCalibration, type RunProbeCalibrationSummary } from "./calibrate.js";
import type { CandidateFactory, CandidateRunner } from "./candidate-client.js";
import { gradeEvalRun, type GradeEvalRunSummary } from "./eval-grader.js";
import { extractSuiteDialogueTurns, runSuiteEvaluation, type RunSuiteEvaluationSummary } from "./eval-runner.js";
import { readEvaluationSpec } from "./evaluation-spec.js";
import { renderInspectMarkdown, stratifiedSampleProbes } from "./inspect.js";
import {
  DEFAULT_MAX_ANSWER_ATTEMPTS,
  DEFAULT_MAX_CRITIC_REVISIONS,
  DEFAULT_MAX_PROBES_PER_VIDEO,
  runProbeBuildLoop,
  type RunProbeBuildLoopSummary,
} from "./probe-loop.js";
import { buildEvalReport, renderEvalReportMarkdown, type EvalComparisonReport } from "./report.js";
import {
  EvalStore,
  PROBE_TYPES,
  type EvalHistoryMode,
  type EvalStoreSummary,
  type ProbeRecord,
  type ProbeStatus,
  type ProbeType,
} from "./store/index.js";
import { DEFAULT_MAX_EASY_RATIO, freezeEvalSuite, type FreezeSuiteReport } from "./suite-freeze.js";

function requireEvalDbExists(evalDbPath: string): void {
  if (!existsSync(evalDbPath)) {
    throw new Error(`评测库不存在：${evalDbPath}（请先初始化 weimingzi-eval.sqlite 并入库评测材料）`);
  }
}

export function parseEvalHistoryMode(raw: string | undefined): EvalHistoryMode {
  const mode = (raw ?? "gold").trim();
  if (mode !== "gold" && mode !== "self") {
    throw new Error(`--history-mode 必须是 gold 或 self（实际 ${mode}）`);
  }
  return mode;
}

export function parseProbeTypeFilter(raw: string | undefined): ProbeType | undefined {
  if (raw === undefined) return undefined;
  const probeType = raw.trim() as ProbeType;
  if (!PROBE_TYPES.includes(probeType)) {
    throw new Error(`未知题型 --type ${probeType}（可选：${PROBE_TYPES.join(", ")}）`);
  }
  return probeType;
}

export function parseProbeTypeList(raw: readonly string[] | undefined): ProbeType[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  const out: ProbeType[] = [];
  for (const item of raw) {
    const t = item.trim() as ProbeType;
    if (!PROBE_TYPES.includes(t)) {
      throw new Error(`未知题型 "${item}"（可选：${PROBE_TYPES.join(", ")}）`);
    }
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

function resolveProbeRunFilter(store: EvalStore, raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "all") return undefined;
  if (raw === "latest") return store.getLatestRun("probe_build")?.id;
  const id = Number(raw.trim());
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new Error(`--run 必须是正整数、latest 或 all（实际 ${raw}）`);
  }
  return id;
}

// ---------------------------------------------------------------------------
// 1. Atomic Stage: `build` (source_materials -> accepted probes)
// ---------------------------------------------------------------------------

export interface BuildEvalProbesOptions {
  evalDbPath?: string;
  videoKeys?: string[];
  limit?: number;
  shuffle?: boolean;
  seed?: number;
  probeTypes?: readonly ProbeType[];
  maxProbesPerVideo?: number;
  maxRevisions?: number;
  maxAnswerAttempts?: number;
  rebuild?: boolean;
  resumeBuildRunId?: number;
  concurrency?: number;
  callMaxAttempts?: number;
  callRetryDelayMs?: number;
  promptsDir?: string;
  skillsDir?: string;
  answerStylePath?: string;
  designSkillPath?: string;
  criticSkillPath?: string;
  verifierSkillPath?: string;
  environment?: NodeJS.ProcessEnv;
  client?: PiClient;
  modelId?: string;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export interface BuildEvalProbesResult {
  action: "build";
  evalDb: string;
  partial: boolean;
  exitCode: 0 | 1;
  build: RunProbeBuildLoopSummary | { skipped: true; reason: string };
}

export async function buildEvalProbesWorkflow(options: BuildEvalProbesOptions = {}): Promise<BuildEvalProbesResult> {
  const evalDbPath = resolve(options.evalDbPath ?? DEFAULT_EVAL_DB);
  requireEvalDbExists(evalDbPath);
  const concurrency = validateConcurrency(options.concurrency ?? 4);
  const callMaxAttempts = validateCallMaxAttempts(options.callMaxAttempts ?? DEFAULT_CALL_MAX_ATTEMPTS);
  const callRetryDelayMs = validateCallRetryDelayMs(options.callRetryDelayMs ?? DEFAULT_CALL_RETRY_DELAY_MS);
  if (options.rebuild && options.resumeBuildRunId !== undefined) {
    throw new Error("build_config_conflict: --rebuild 与 --resume-build 互斥");
  }

  const evalStore = new EvalStore(evalDbPath);
  try {
    const signal = combineSignals(evalStore.signal, options.signal);
    throwIfAborted(signal);

    let sources = evalStore.listSourceMaterials({ videoKeys: options.videoKeys });
    if (options.shuffle) {
      const rng = options.seed !== undefined ? createSeededRng(options.seed) : Math.random;
      shuffleInPlace(sources, rng);
    }
    if (options.limit !== undefined) {
      sources = sources.slice(0, options.limit);
    }

    if (options.resumeBuildRunId !== undefined) {
      const plannedSourceIds = new Set(
        evalStore.listBuildPlans({ originRunId: options.resumeBuildRunId }).map((p) => p.sourceMaterialId),
      );
      sources = sources.filter((s) => plannedSourceIds.has(s.id));
    }

    const targets = options.rebuild || options.resumeBuildRunId !== undefined
      ? sources
      : sources.filter((source) => {
          const latest = evalStore.listBuildPlans({ sourceMaterialId: source.id, latestOnly: true }).at(-1);
          return !latest || !["done", "skipped"].includes(latest.status);
        });

    if (targets.length === 0) {
      return {
        action: "build",
        evalDb: evalDbPath,
        partial: false,
        exitCode: 0,
        build: {
          skipped: true,
          reason: sources.length === 0 ? "评测库尚无已入库材料（source_materials 为空）" : "所选评测材料均已完成造题",
        },
      };
    }

    const assets = await loadEvalBuildAssets({
      promptsDir: options.promptsDir,
      skillsDir: options.skillsDir,
      answerStylePath: options.answerStylePath,
      designSkillPath: options.designSkillPath,
      criticSkillPath: options.criticSkillPath,
      verifierSkillPath: options.verifierSkillPath,
    });
    const env = options.environment ?? process.env;
    const engineCfg = options.client ? undefined : readEvalEngineConfig(env);
    const client = options.client ?? createPiClient(engineCfg!);
    const modelId = options.modelId ?? engineCfg?.endpoint.modelId ?? "injected-build-model";

    options.onProgress?.(`[eval build] 造题 ${targets.length} 份材料（模型=${modelId}）...`);
    const summary = await runProbeBuildLoop({
      evalStore,
      sources: targets,
      prompts: assets.prompts,
      skills: assets.skills,
      modelId,
      client,
      allowedTypes: options.probeTypes,
      maxProbesPerVideo: options.maxProbesPerVideo ?? DEFAULT_MAX_PROBES_PER_VIDEO,
      maxRevisions: options.maxRevisions ?? DEFAULT_MAX_CRITIC_REVISIONS,
      maxAnswerAttempts: options.maxAnswerAttempts ?? DEFAULT_MAX_ANSWER_ATTEMPTS,
      concurrency,
      callMaxAttempts,
      callRetryDelayMs,
      rebuild: options.rebuild,
      resumeBuildRunId: options.resumeBuildRunId,
      signal,
      onProgress: options.onProgress,
    });

    return {
      action: "build",
      evalDb: evalDbPath,
      partial: summary.partial,
      exitCode: summary.partial ? 1 : 0,
      build: summary,
    };
  } finally {
    evalStore.close();
  }
}

// ---------------------------------------------------------------------------
// 2. Atomic Stage: `calibrate` (accepted probes -> calibrated difficulties)
// ---------------------------------------------------------------------------

export interface CalibrateEvalProbesOptions {
  evalDbPath?: string;
  runSpec?: string;
  executionRunSpec?: string;
  probeTypes?: readonly ProbeType[];
  recalibrate?: boolean;
  resumeCalibrationBatchId?: number;
  abandonCalibrationBatchId?: number;
  bareModel?: string;
  graderModel?: string;
  promptsDir?: string;
  skillsDir?: string;
  environment?: NodeJS.ProcessEnv;
  concurrency?: number;
  callMaxAttempts?: number;
  callRetryDelayMs?: number;
  bareClient?: PiClient;
  graderClient?: PiClient;
  modelId?: string;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export interface CalibrateEvalProbesResult {
  action: "calibrate";
  evalDb: string;
  partial: boolean;
  exitCode: 0 | 1;
  calibrate: RunProbeCalibrationSummary | { skipped: true; reason: string };
}

async function calibrateWorkflowProbes(
  store: EvalStore,
  probes: ProbeRecord[],
  options: CalibrateEvalProbesOptions,
  signal?: AbortSignal,
): Promise<RunProbeCalibrationSummary> {
  if (options.resumeCalibrationBatchId !== undefined && options.abandonCalibrationBatchId !== undefined) {
    throw new Error("calibration_spec_conflict: 续跑与放弃互斥");
  }
  const operationId = options.resumeCalibrationBatchId ?? options.abandonCalibrationBatchId;
  const operation = operationId === undefined ? undefined : store.getBatch(operationId);
  if (operationId !== undefined && (!operation || operation.kind !== "calibration" || probes.length !== 1 || probes[0].id !== operation.objectId)) {
    throw new Error("calibration_spec_conflict: 标定批次不属于所选考题");
  }
  const stored = options.resumeCalibrationBatchId !== undefined
    ? operation
    : operation && !options.recalibrate
      ? store.getBatchState("calibration", operation.objectId).published ?? undefined
      : undefined;
  const spec = stored?.spec;
  const behaviors = (spec?.runnerBehaviors ?? {}) as { bare?: BatchRunnerBehavior; grader?: BatchRunnerBehavior };
  const assets = spec
    ? { prompts: spec.prompts as unknown as CalibrationPrompts, skills: spec.skills as EvalSkillSnapshot[] }
    : await loadCalibrationAssets({ promptsDir: options.promptsDir, skillsDir: options.skillsDir });
  const bareModelId = spec ? String(spec.bareModelId) : options.bareModel;
  const graderModelId = spec ? String(spec.graderModelId) : options.graderModel;
  if (spec && (
    (options.bareModel !== undefined && options.bareModel !== bareModelId) ||
    (options.graderModel !== undefined && options.graderModel !== graderModelId)
  )) {
    throw new Error("calibration_spec_conflict: 显式模型与保存的标定规格不同");
  }
  if (stored && (options.promptsDir !== undefined || options.skillsDir !== undefined)) {
    throw new Error("calibration_spec_conflict: 显式续跑使用保存的提示词和 Skill，请省略目录覆盖");
  }
  const environment = options.environment ?? process.env;
  const complete = stored?.status === "completed";
  const bareCfg = options.bareClient || complete
    ? undefined
    : behaviors.bare
      ? restoreBatchEngineConfig(behaviors.bare, "bare", environment)
      : spec
        ? undefined
        : readEngineConfig({ ...environment, ...(bareModelId ? { LLM_MODEL: bareModelId } : {}) });
  const graderCfg = options.graderClient || complete
    ? undefined
    : behaviors.grader
      ? restoreBatchEngineConfig(behaviors.grader, "grader", environment)
      : spec
        ? undefined
        : readEvalEngineConfig({ ...environment, ...(graderModelId ? { EVAL_LLM_MODEL: graderModelId } : {}) });
  const missingClient: PiClient = {
    execute: async () => { throw new Error("batch_spec_incomplete: 注入的历史 adapter 须由调用者提供"); },
  };
  return runProbeCalibration({
    evalStore: store,
    probes,
    prompts: assets.prompts,
    skills: assets.skills,
    bareModelId: bareModelId ?? bareCfg?.endpoint.modelId ?? options.modelId ?? "bare-model",
    graderModelId: graderModelId ?? graderCfg?.endpoint.modelId ?? options.modelId ?? "grader-model",
    bareClient: options.bareClient ?? (bareCfg ? createPiClient(bareCfg) : missingClient),
    graderClient: options.graderClient ?? (graderCfg ? createPiClient(graderCfg) : missingClient),
    runnerBehaviors: {
      bare: behaviors.bare ?? (bareCfg ? snapshotBatchRunnerBehavior(bareCfg) : undefined),
      grader: behaviors.grader ?? (graderCfg ? snapshotBatchRunnerBehavior(graderCfg) : undefined),
    },
    resumeCalibrationBatchId: options.resumeCalibrationBatchId,
    abandonCalibrationBatchId: options.abandonCalibrationBatchId,
    recalibrate: options.recalibrate,
    concurrency: options.concurrency,
    callMaxAttempts: options.callMaxAttempts,
    callRetryDelayMs: options.callRetryDelayMs,
    signal,
    onProgress: options.onProgress,
  });
}

export async function calibrateEvalProbesWorkflow(options: CalibrateEvalProbesOptions = {}): Promise<CalibrateEvalProbesResult> {
  const evalDbPath = resolve(options.evalDbPath ?? DEFAULT_EVAL_DB);
  requireEvalDbExists(evalDbPath);
  if (options.runSpec !== undefined && options.executionRunSpec !== undefined) {
    throw new Error("--run 与 --execution-run 只能指定一个");
  }

  const evalStore = new EvalStore(evalDbPath);
  try {
    const signal = combineSignals(evalStore.signal, options.signal);
    throwIfAborted(signal);

    const calibrationBatchId = options.resumeCalibrationBatchId ?? options.abandonCalibrationBatchId;
    if (calibrationBatchId !== undefined) {
      const batch = evalStore.getBatch(calibrationBatchId);
      const probe = batch?.kind === "calibration" ? evalStore.getProbe(batch.objectId) : undefined;
      if (!batch || !probe || probe.status !== "accepted") {
        throw new Error("calibration_spec_conflict: 标定批次缺失或考题尚未通过");
      }
      const summary = await calibrateWorkflowProbes(evalStore, [probe], options, signal);
      const partial = summary.errors > 0 || summary.remaining > 0;
      return { action: "calibrate", evalDb: evalDbPath, partial, exitCode: partial ? 1 : 0, calibrate: summary };
    }

    const runId = resolveProbeRunFilter(evalStore, options.runSpec);
    const executionRunId = resolveProbeRunFilter(evalStore, options.executionRunSpec);
    const accepted = evalStore.listProbes({
      runId,
      executionRunId,
      status: "accepted",
      probeTypes: options.probeTypes,
    });
    const toCalibrate = options.recalibrate
      ? accepted
      : accepted.filter((p) => {
          const state = evalStore.getBatchState("calibration", p.id);
          return p.difficulty === null || state.pending !== null || !state.published || state.provenance !== "verified";
        });

    if (toCalibrate.length === 0) {
      return {
        action: "calibrate",
        evalDb: evalDbPath,
        partial: false,
        exitCode: 0,
        calibrate: {
          skipped: true,
          reason: accepted.length === 0 ? "尚无已通过（accepted）的考题" : "所有通过考题均已完成标定",
        },
      };
    }

    options.onProgress?.(`[eval calibrate] 标定 ${toCalibrate.length} 道考题...`);
    const summary = await calibrateWorkflowProbes(evalStore, toCalibrate, options, signal);
    const partial = summary.errors > 0 || summary.remaining > 0;
    return { action: "calibrate", evalDb: evalDbPath, partial, exitCode: partial ? 1 : 0, calibrate: summary };
  } finally {
    evalStore.close();
  }
}

// ---------------------------------------------------------------------------
// 3. Atomic Stage: `freeze` (calibrated accepted probes -> immutable suite)
// ---------------------------------------------------------------------------

export interface FreezeEvalSuiteWorkflowOptions {
  evalDbPath?: string;
  suiteName: string;
  runSpec?: string;
  executionRunSpec?: string;
  probeTypes?: readonly ProbeType[];
  maxEasyRatio?: number;
  allowUncalibrated?: boolean;
  allowActiveRuns?: boolean;
  allowPartialBuild?: boolean;
  exportPath?: string;
  manifestOutPath?: string;
  signal?: AbortSignal;
}

export async function freezeEvalSuiteWorkflow(options: FreezeEvalSuiteWorkflowOptions): Promise<{
  action: "freeze";
  evalDb: string;
  freeze: FreezeSuiteReport;
}> {
  const evalDbPath = resolve(options.evalDbPath ?? DEFAULT_EVAL_DB);
  requireEvalDbExists(evalDbPath);
  if (options.runSpec !== undefined && options.executionRunSpec !== undefined) {
    throw new Error("--run 与 --execution-run 只能指定一个");
  }

  const evalStore = new EvalStore(evalDbPath);
  try {
    const signal = combineSignals(evalStore.signal, options.signal);
    throwIfAborted(signal);
    const runId = resolveProbeRunFilter(evalStore, options.runSpec);
    const executionRunId = resolveProbeRunFilter(evalStore, options.executionRunSpec);
    const freeze = await freezeEvalSuite({
      evalStore,
      name: options.suiteName,
      runId,
      executionRunId,
      probeTypes: options.probeTypes,
      maxEasyRatio: options.maxEasyRatio ?? DEFAULT_MAX_EASY_RATIO,
      allowUncalibrated: options.allowUncalibrated,
      allowActiveRuns: options.allowActiveRuns,
      allowPartialBuild: options.allowPartialBuild,
      exportPath: options.exportPath,
      manifestOutPath: options.manifestOutPath,
      signal,
    });
    return { action: "freeze", evalDb: evalDbPath, freeze };
  } finally {
    evalStore.close();
  }
}

// ---------------------------------------------------------------------------
// 4. Atomic Stage: `evaluate` (candidate blind inference + grading + optional report)
// ---------------------------------------------------------------------------

export interface EvaluateCandidateWorkflowOptions {
  evalDbPath?: string;
  suiteName: string;
  candidate: string;
  modelId?: string;
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  historyMode?: EvalHistoryMode;
  systemPrompt?: string;
  systemPromptFile?: string;
  noSystemPrompt?: boolean;
  temperature?: number;
  maxTokens?: number;
  resumeRunId?: number;
  parentRunId?: number;
  limit?: number;
  graderModel?: string;
  allowSameModel?: boolean;
  regrade?: boolean;
  resumeGradeBatchId?: number;
  abandonGradeBatchId?: number;
  concurrency?: number;
  callMaxAttempts?: number;
  callRetryDelayMs?: number;
  promptsDir?: string;
  skillsDir?: string;
  outPath?: string;
  jsonOutPath?: string;
  /** Optional injectable clients for tests. */
  candidateFactory?: CandidateFactory;
  runCandidate?: CandidateRunner;
  candidateSpecHash?: string;
  stripThinkTags?: boolean;
  environment?: NodeJS.ProcessEnv;
  graderClient?: PiClient;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export interface EvaluateCandidateWorkflowResult {
  action: "evaluate";
  evalDb: string;
  run: RunSuiteEvaluationSummary;
  grade: GradeEvalRunSummary;
  reportOutPath?: string;
  jsonOutPath?: string;
}

export async function evaluateEvalCandidateWorkflow(
  options: EvaluateCandidateWorkflowOptions,
): Promise<EvaluateCandidateWorkflowResult> {
  const evalDbPath = resolve(options.evalDbPath ?? DEFAULT_EVAL_DB);
  requireEvalDbExists(evalDbPath);
  const suiteName = nonEmpty(options.suiteName, "--suite");
  const candidate = nonEmpty(options.candidate, "--candidate");

  const evalStore = new EvalStore(evalDbPath);
  try {
    const signal = combineSignals(evalStore.signal, options.signal);
    throwIfAborted(signal);
    evalStore.ensureRecovered();

    const explicitGrade = options.resumeGradeBatchId === undefined ? undefined : evalStore.getBatch(options.resumeGradeBatchId);
    if (options.resumeGradeBatchId !== undefined && (!explicitGrade || explicitGrade.kind !== "grading")) {
      throw new Error("batch_config_conflict: 指定的批卷批次不存在");
    }
    if (options.resumeGradeBatchId !== undefined && options.abandonGradeBatchId !== undefined) {
      throw new Error("batch_config_conflict: 续跑与放弃批卷批次互斥");
    }

    const resolvedSys = await resolveCandidateSystemPrompt({
      systemPrompt: options.systemPrompt,
      systemPromptFile: options.systemPromptFile,
      noSystemPrompt: options.noSystemPrompt,
      isResuming: options.resumeRunId !== undefined,
      env: options.environment,
    });

    if (options.resumeRunId !== undefined) {
      const existingRun = evalStore.getEvalRun(options.resumeRunId);
      if (existingRun) {
        if (explicitGrade && explicitGrade.objectId !== existingRun.id) {
          throw new Error("batch_config_conflict: 批卷批次不属于该评测运行");
        }
        const existingSpec = readEvaluationSpec(existingRun);
        if (existingSpec) {
          const expectedTurns = evalStore
            .listSuiteItems(existingSpec.suiteId)
            .filter((item) => existingSpec.itemIds.includes(item.id))
            .reduce((sum, item) => sum + extractSuiteDialogueTurns(item).length, 0);
          const doneTurns = evalStore.listEvalPredictions(existingRun.id).filter((p) => p.error === null).length;
          if (doneTurns > expectedTurns) {
            throw new Error("eval_run_corrupt: 预测数超出套卷总轮数");
          }
        }
      }
    }

    options.onProgress?.(`[eval evaluate 1/2] 候选模型 ${candidate} 脱稿作答套卷 ${suiteName}...`);
    const runSummary = await runSuiteEvaluation({
      evalStore,
      suiteName,
      candidate,
      modelId: options.modelId,
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      timeoutMs: options.timeoutMs,
      historyMode: options.historyMode,
      systemPrompt: resolvedSys.systemPrompt,
      temperature: options.temperature,
      maxTokens: options.maxTokens,
      candidateFactory: options.candidateFactory,
      runCandidate: options.runCandidate,
      candidateSpecHash: options.candidateSpecHash,
      stripThinkTags: options.stripThinkTags,
      parentRunId: options.parentRunId,
      environment: options.environment,
      signal,
      resumeRunId: options.resumeRunId,
      limit: options.limit,
      concurrency: options.concurrency,
      callMaxAttempts: options.callMaxAttempts,
      callRetryDelayMs: options.callRetryDelayMs,
      onProgress: options.onProgress,
    });

    const gradeState = evalStore.getBatchState("grading", runSummary.evalRunId);
    const cachedGrade = !options.regrade && (!gradeState.pending || options.abandonGradeBatchId !== undefined) ? gradeState.published : null;
    const storedGrade = explicitGrade ?? cachedGrade;
    if (explicitGrade && (options.promptsDir !== undefined || options.skillsDir !== undefined)) {
      throw new Error("batch_config_conflict: 显式续跑使用保存的提示词和 Skill，请省略目录覆盖");
    }
    const storedBehavior = storedGrade?.spec.graderBehavior as BatchRunnerBehavior | undefined;
    const calAssets = storedGrade
      ? { prompts: { evalGrader: String(storedGrade.spec.graderPrompt) }, skills: (storedGrade.spec.skills ?? []) as EvalSkillSnapshot[] }
      : await loadCalibrationAssets({ promptsDir: options.promptsDir, skillsDir: options.skillsDir });
    const storedModel = storedGrade ? String(storedGrade.spec.graderModelId) : undefined;
    if (explicitGrade && options.graderModel !== undefined && options.graderModel !== storedModel) {
      throw new Error("batch_config_conflict: 显式批卷模型与保存规格不同");
    }
    const env = options.environment ?? process.env;
    const hasGradeTargets = evalStore.listEvalPredictions(runSummary.evalRunId).some((prediction) =>
      prediction.error === null && prediction.outputText !== null && prediction.outputText.trim().length > 0);
    const graderCfg = !hasGradeTargets || options.graderClient || cachedGrade || (explicitGrade?.status === "completed")
      ? undefined
      : storedBehavior
        ? restoreBatchEngineConfig(storedBehavior, "grader", env)
        : explicitGrade
          ? undefined
          : readEvalEngineConfig({ ...env, ...(options.graderModel ? { EVAL_LLM_MODEL: options.graderModel } : {}) });
    const graderModelId = storedModel ?? options.graderModel ?? graderCfg?.endpoint.modelId ?? "injected-grader-model";
    const graderClient: PiClient = options.graderClient ?? (graderCfg
      ? createPiClient(graderCfg)
      : {
          execute: async () => {
            throw new Error("batch_spec_incomplete: 批次缺少可恢复的模型行为配置，请注入同一 adapter 或放弃后重新批卷");
          },
        });
    options.onProgress?.(`[eval evaluate 2/2] 批卷 eval_run #${runSummary.evalRunId}（裁判=${graderModelId}）...`);
    const gradeSummary = await gradeEvalRun({
      evalStore,
      evalRunId: runSummary.evalRunId,
      signal,
      graderPrompt: calAssets.prompts.evalGrader,
      graderClient,
      graderModelId,
      allowSameModel: options.allowSameModel,
      regrade: options.regrade,
      resumeGradeBatchId: options.resumeGradeBatchId,
      abandonGradeBatchId: options.abandonGradeBatchId,
      graderBehavior: storedBehavior ?? (graderCfg ? snapshotBatchRunnerBehavior(graderCfg) : undefined),
      skills: calAssets.skills,
      concurrency: options.concurrency,
      callMaxAttempts: options.callMaxAttempts,
      callRetryDelayMs: options.callRetryDelayMs,
      onProgress: options.onProgress,
    });

    let reportOutPath: string | undefined;
    let jsonOutPath: string | undefined;
    if (options.outPath || options.jsonOutPath) {
      const report = buildEvalReport({
        evalStore,
        suites: [suiteName],
        candidates: [candidate],
        historyMode: runSummary.historyMode,
      });
      if (options.outPath) {
        reportOutPath = await writeOutputFile(options.outPath, renderEvalReportMarkdown(report) + "\n");
      }
      if (options.jsonOutPath) {
        jsonOutPath = await writeOutputFile(options.jsonOutPath, JSON.stringify(report, null, 2) + "\n");
      }
    }

    return {
      action: "evaluate",
      evalDb: evalDbPath,
      run: runSummary,
      grade: gradeSummary,
      ...(reportOutPath ? { reportOutPath } : {}),
      ...(jsonOutPath ? { jsonOutPath } : {}),
    };
  } finally {
    evalStore.close();
  }
}

// ---------------------------------------------------------------------------
// 5. Read-only Workflows: `report` / `compare` / `inspect` / `suites`
// ---------------------------------------------------------------------------

export async function buildEvalReportWorkflow(options: {
  evalDbPath?: string;
  suites?: string[];
  candidates?: string[];
  baselineCandidate?: string;
  targetCandidate?: string;
  historyMode?: EvalHistoryMode;
  outPath?: string;
  jsonOutPath?: string;
}): Promise<{ report: EvalComparisonReport; markdown: string; summary: Record<string, unknown> }> {
  const evalDbPath = resolve(options.evalDbPath ?? DEFAULT_EVAL_DB);
  requireEvalDbExists(evalDbPath);
  const evalStore = new EvalStore(evalDbPath, { readOnly: true });
  try {
    const candidates = options.candidates ?? (
      options.baselineCandidate && options.targetCandidate
        ? [options.baselineCandidate, options.targetCandidate]
        : undefined
    );
    const report = buildEvalReport({
      evalStore,
      suites: options.suites,
      candidates,
      baselineCandidate: options.baselineCandidate,
      historyMode: options.historyMode,
    });
    const markdown = renderEvalReportMarkdown(report);
    const outPath = options.outPath ? await writeOutputFile(options.outPath, markdown + "\n") : undefined;
    const jsonOutPath = options.jsonOutPath
      ? await writeOutputFile(options.jsonOutPath, JSON.stringify(report, null, 2) + "\n")
      : undefined;

    return {
      report,
      markdown,
      summary: {
        evalDb: evalDbPath,
        suites: report.suites,
        candidates: report.candidates,
        entryCount: report.entries.length,
        comparisonCount: report.comparisons.length,
        ...(outPath ? { outPath } : {}),
        ...(jsonOutPath ? { jsonOutPath } : {}),
      },
    };
  } finally {
    evalStore.close();
  }
}

export async function inspectEvalProbesWorkflow(options: {
  evalDbPath?: string;
  runSpec?: string;
  executionRunSpec?: string;
  status?: string;
  probeType?: ProbeType;
  sampleSize?: number;
  seed?: number;
  outPath?: string;
}): Promise<{ markdown: string; summary: Record<string, unknown> }> {
  const evalDbPath = resolve(options.evalDbPath ?? DEFAULT_EVAL_DB);
  requireEvalDbExists(evalDbPath);
  const evalStore = new EvalStore(evalDbPath, { readOnly: true });
  try {
    if (options.runSpec !== undefined && options.executionRunSpec !== undefined) {
      throw new Error("--run 与 --execution-run 只能指定一个");
    }
    const runId = resolveProbeRunFilter(evalStore, options.runSpec);
    if (options.executionRunSpec === "all") throw new Error("--execution-run 必须是正整数或 latest");
    const executionRunId = resolveProbeRunFilter(evalStore, options.executionRunSpec);
    if (options.executionRunSpec === "latest" && executionRunId === undefined) throw new Error("尚无造题执行记录");
    const validStatuses: ProbeStatus[] = ["draft", "accepted", "rejected", "dropped"];
    const status =
      options.status && options.status !== "all"
        ? (validStatuses.includes(options.status as ProbeStatus)
          ? (options.status as ProbeStatus)
          : (() => {
              throw new Error(`未知 --status "${options.status}"（可选：draft/accepted/rejected/dropped/all）`);
            })())
        : undefined;

    const matched = evalStore.listProbes({
      runId,
      executionRunId,
      status,
      probeType: options.probeType,
    });
    const picked =
      options.sampleSize !== undefined
        ? stratifiedSampleProbes(matched, options.sampleSize, options.seed ?? 42)
        : matched;
    const markdown = renderInspectMarkdown(evalStore, runId, picked, matched.length, executionRunId);
    const outPath = options.outPath ? await writeOutputFile(options.outPath, markdown + "\n") : undefined;

    return {
      markdown,
      summary: {
        evalDb: evalDbPath,
        runId: runId ?? "all",
        executionRunId: executionRunId ?? null,
        matched: matched.length,
        displayed: picked.length,
        ...(outPath ? { outPath } : {}),
      },
    };
  } finally {
    evalStore.close();
  }
}

export function listEvalSuitesWorkflow(options: { evalDbPath?: string } = {}): EvalStoreSummary & {
  evalDb: string;
  recentEvalRuns: Array<{
    id: number;
    suiteName: string;
    candidate: string;
    model: string;
    historyMode: EvalHistoryMode;
    status: string;
    startedAt: string;
  }>;
} {
  const evalDbPath = resolve(options.evalDbPath ?? DEFAULT_EVAL_DB);
  requireEvalDbExists(evalDbPath);
  const evalStore = new EvalStore(evalDbPath, { readOnly: true });
  try {
    const summary = evalStore.getSummary();
    const recentEvalRuns = evalStore
      .listEvalRuns()
      .slice(-20)
      .reverse()
      .map((r) => ({
        id: r.id,
        suiteName: r.suiteName,
        candidate: r.candidate,
        model: r.model,
        historyMode: r.historyMode,
        status: r.status,
        startedAt: r.startedAt,
      }));
    return {
      evalDb: evalDbPath,
      ...summary,
      recentEvalRuns,
    };
  } finally {
    evalStore.close();
  }
}
