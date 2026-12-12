import { resolve } from "node:path";
import {
  createEnvLogger,
  createPiClient,
  readEngineConfig,
  sanitizeEngineConfig,
  type EngineConfig,
  type Logger,
  type PiClient,
  type PiModelOptions,
} from "../engine/index.js";
import { combineSignals, throwIfAborted } from "../shared/cancellation.js";
import { appendTimestampToPath, formatLocalTimestamp } from "../shared/cli-helpers.js";
import { protectedDatabaseFiles, resolveAndValidateOutputPlan } from "../shared/output-plan.js";
import { publishOutputFiles } from "../shared/output-publication.js";
import { DEFAULT_MAIN_DB } from "../shared/paths.js";
import {
  DEFAULT_CALL_MAX_ATTEMPTS,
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
import { ALL_SFT_PROFILES, DEFAULT_SFT_PROFILE, type SftProfile } from "../shared/types.js";
import { createSeededRng, extractVideoKey, sha256Hex, shuffleInPlace } from "../shared/utils.js";
import type { WebSearchRunner } from "../shared/web-search.js";
import {
  loadDialogueAssets,
  loadQuestionAssets,
  type SftSkillOverrides,
} from "./assets.js";
import {
  loadTargetQuestions,
  runDialogueBatch,
  type DialogueRoleCallOptions,
} from "./dialogue-loop.js";
import {
  queryProcessedVideoIndex,
  runQuestionGeneration,
  type SftQuestionMaterial,
} from "./question-gen.js";
import { DataMakerStore, formatSamplesJsonl, type DedupPolicy } from "./store/index.js";
import { defaultMaxSearchCallsForProfile, resolveDefaultSftAnswerTools, type SftAnswerToolDeps } from "./tools.js";

export const DEFAULT_SFT_MAX_TURNS = 3;
export const DEFAULT_SFT_MAX_ATTEMPTS = 4;

// --- 1. Atomic Read-Only Status Workflow (DB-only) ---

export interface SftStatusReport {
  readonly db: string;
  readonly profile?: SftProfile;
  readonly totalMaterials: number;
  readonly processedMaterials: number;
  readonly unprocessedMaterials: number;
  readonly processedByProfile: Record<SftProfile, { processedMaterials: number; unprocessedMaterials: number }>;
  readonly unjudgedQuestionsForMaxTurns: number;
  readonly maxTurns: number;
}

export async function getSftStatus(options: {
  dbPath?: string;
  profile?: SftProfile;
  maxTurns?: number;
} = {}): Promise<SftStatusReport> {
  const dbPath = resolve(options.dbPath ?? DEFAULT_MAIN_DB);
  const maxTurns = validateMaxTurns(options.maxTurns ?? DEFAULT_SFT_MAX_TURNS);

  const store = new DataMakerStore(dbPath, { readOnly: true });
  try {
    const materials = store.listMaterials();
    const { processedSha256s } = queryProcessedVideoIndex(store, options.profile);
    const processedMaterials = materials.filter((m) => processedSha256s.has(m.sha256)).length;

    const processedByProfile = {} as Record<SftProfile, { processedMaterials: number; unprocessedMaterials: number }>;
    for (const profile of ALL_SFT_PROFILES) {
      const idx = queryProcessedVideoIndex(store, profile);
      const count = materials.filter((m) => idx.processedSha256s.has(m.sha256)).length;
      processedByProfile[profile] = {
        processedMaterials: count,
        unprocessedMaterials: materials.length - count,
      };
    }

    const unjudged = loadTargetQuestions(store, {
      onlyUnjudged: true,
      maxTurns,
      generationProfile: options.profile,
    });

    return {
      db: dbPath,
      ...(options.profile ? { profile: options.profile } : {}),
      totalMaterials: materials.length,
      processedMaterials,
      unprocessedMaterials: materials.length - processedMaterials,
      processedByProfile,
      unjudgedQuestionsForMaxTurns: unjudged.length,
      maxTurns,
    };
  } finally {
    store.close();
  }
}

// --- 2. Atomic Stage 1 Workflow: Question Generation ---

export interface SftQuestionWorkflowOptions {
  readonly signal?: AbortSignal;
  readonly dbPath?: string;
  /** Optional caller-provided materials; defaults to reading pre-ingested `materials` from SQLite. */
  readonly materials?: readonly SftQuestionMaterial[];
  readonly videoIds?: readonly string[];
  readonly profile?: SftProfile;
  readonly limit?: number;
  readonly shuffle?: boolean;
  readonly seed?: number;
  readonly force?: boolean;
  readonly maxQuestionsPerVideo?: number;
  readonly concurrency?: number;
  readonly callMaxAttempts?: number;
  readonly callRetryDelayMs?: number;
  readonly promptsDir?: string;
  readonly skillsDir?: string;
  readonly promptPath?: string;
  readonly skillPath?: string;
  readonly config?: EngineConfig;
  readonly callOptions?: PiModelOptions;
  readonly client?: PiClient;
  readonly logger?: Logger;
  readonly onProgress?: (message: string) => void;
}

export async function runSftQuestionWorkflow(
  options: SftQuestionWorkflowOptions = {},
): Promise<Record<string, unknown>> {
  throwIfAborted(options.signal);

  const dbPath = resolve(options.dbPath ?? DEFAULT_MAIN_DB);
  const profile = options.profile ?? DEFAULT_SFT_PROFILE;
  const limit = options.limit ?? 10;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("--limit 必须是正整数");
  }
  const concurrency = validateConcurrency(options.concurrency ?? 10);
  const callMaxAttempts = validateCallMaxAttempts(options.callMaxAttempts ?? DEFAULT_CALL_MAX_ATTEMPTS);
  const callRetryDelayMs = validateCallRetryDelayMs(options.callRetryDelayMs ?? DEFAULT_CALL_RETRY_DELAY_MS);
  const defaultMaxQ = profile === "trap" || profile === "todo" || profile === "clarify"
    ? 2
    : undefined;
  const maxQuestionsPerVideo = options.maxQuestionsPerVideo ?? defaultMaxQ;

  const assets = await loadQuestionAssets({
    profile,
    promptsDir: options.promptsDir,
    skillsDir: options.skillsDir,
    promptPath: options.promptPath,
    skillPath: options.skillPath,
  });
  throwIfAborted(options.signal);

  const config = structuredClone(options.config ?? readEngineConfig());
  const logger = options.logger ?? createEnvLogger();
  const client = options.client ?? createPiClient(config, { logger });

  const store = new DataMakerStore(dbPath);
  const signal = combineSignals(options.signal, store.signal);
  try {
    throwIfAborted(signal);
    store.markInterruptedRuns();

    const allMaterials: SftQuestionMaterial[] = options.materials
      ? [...options.materials]
      : store.listMaterials().map((row) => ({
          id: row.id,
          videoId: row.video_id,
          content: row.content,
          sha256: row.sha256,
          sourcePath: row.source_path,
        }));

    const videoFilter = options.videoIds && options.videoIds.length > 0
      ? new Set(options.videoIds.map((v) => v.trim()).filter(Boolean))
      : undefined;

    const filtered = videoFilter
      ? allMaterials.filter((m) => videoFilter.has(m.videoId) || videoFilter.has(extractVideoKey(m.videoId)))
      : allMaterials;

    const { processedSha256s } = queryProcessedVideoIndex(store, profile);
    const pool = options.force
      ? [...filtered]
      : filtered.filter((m) => !m.sha256 || !processedSha256s.has(m.sha256));

    if (options.shuffle) {
      const rng = options.seed !== undefined ? createSeededRng(options.seed) : Math.random;
      shuffleInPlace(pool, rng);
    }
    const selected = pool.slice(0, limit);

    if (selected.length === 0) {
      return {
        db: dbPath,
        profile,
        selectedMaterials: 0,
        savedQuestions: 0,
        generatedQuestionIds: [],
        errors: 0,
        integrityOk: store.checkIntegrity().ok,
        message: "没有待出题的未处理材料",
      };
    }

    const summary = await runQuestionGeneration({
      store,
      signal,
      config,
      client,
      systemPrompt: assets.systemPrompt,
      skill: assets.skill,
      materials: selected,
      concurrency,
      profile,
      callMaxAttempts,
      callRetryDelayMs,
      force: options.force,
      maxQuestionsPerVideo,
      callOptions: options.callOptions,
      logger,
      onProgress: options.onProgress,
    });

    return {
      db: dbPath,
      profile,
      ...summary,
    };
  } finally {
    store.close();
  }
}

// --- 3. Atomic Stage 2 Workflow: Multi-Turn Dialogue + Judge + Followup ---

export interface SftDialogueWorkflowOptions {
  readonly signal?: AbortSignal;
  readonly dbPath?: string;
  readonly profile?: SftProfile;
  readonly videoId?: string;
  readonly questionIds?: number[];
  readonly onlyUnjudged?: boolean;
  readonly maxTurns?: number;
  readonly maxAttempts?: number;
  readonly concurrency?: number;
  readonly callMaxAttempts?: number;
  readonly callRetryDelayMs?: number;
  readonly promptsDir?: string;
  readonly skillsDir?: string;
  readonly skillOverrides?: SftSkillOverrides;
  readonly enableSearch?: boolean;
  readonly webSearchRunner?: WebSearchRunner;
  readonly answerTools?: SftAnswerToolDeps;
  readonly config?: EngineConfig;
  readonly roleCallOptions?: DialogueRoleCallOptions;
  readonly client?: PiClient;
  readonly logger?: Logger;
  readonly onProgress?: (message: string) => void;
}

export async function runSftDialogueWorkflow(
  options: SftDialogueWorkflowOptions = {},
): Promise<Record<string, unknown>> {
  throwIfAborted(options.signal);

  const dbPath = resolve(options.dbPath ?? DEFAULT_MAIN_DB);
  const profile = options.profile ?? DEFAULT_SFT_PROFILE;
  const maxTurns = validateMaxTurns(options.maxTurns ?? DEFAULT_SFT_MAX_TURNS);
  const maxAttempts = validateMaxAttempts(options.maxAttempts ?? DEFAULT_SFT_MAX_ATTEMPTS);
  const concurrency = validateConcurrency(options.concurrency ?? 10);
  const callMaxAttempts = validateCallMaxAttempts(options.callMaxAttempts ?? DEFAULT_CALL_MAX_ATTEMPTS);
  const callRetryDelayMs = validateCallRetryDelayMs(options.callRetryDelayMs ?? DEFAULT_CALL_RETRY_DELAY_MS);
  const onlyUnjudged = Boolean(options.onlyUnjudged);

  const assets = await loadDialogueAssets({
    profile,
    maxTurns,
    promptsDir: options.promptsDir,
    skillsDir: options.skillsDir,
    skillOverrides: options.skillOverrides,
  });
  throwIfAborted(options.signal);

  const config = structuredClone(options.config ?? readEngineConfig());
  const sanitizedModel = sanitizeEngineConfig(config);
  const logger = options.logger ?? createEnvLogger();
  const client = options.client ?? createPiClient(config, { logger });

  const answerTools = options.answerTools ?? (!options.client
    ? resolveDefaultSftAnswerTools({
        profile,
        enableSearch: options.enableSearch,
        webSearchRunner: options.webSearchRunner,
        simulatorClient: client,
      })
    : undefined);

  const store = new DataMakerStore(dbPath);
  const signal = combineSignals(options.signal, store.signal);
  try {
    throwIfAborted(signal);
    store.markInterruptedRuns();

    const targets = loadTargetQuestions(store, {
      videoId: options.videoId,
      questionIds: options.questionIds,
      onlyUnjudged,
      maxTurns,
      generationProfile: options.profile,
    });

    if (onlyUnjudged && targets.length === 0) {
      return {
        db: dbPath,
        profile,
        maxTurns,
        onlyUnjudged: true,
        selectedQuestions: 0,
        errors: 0,
        integrityOk: store.checkIntegrity().ok,
        message: "没有需要处理的未质检问题",
      };
    }

    const summary = await runDialogueBatch({
      store,
      signal,
      client,
      ...(answerTools ? { answerTools } : {}),
      prompts: assets.prompts,
      skills: assets.skills,
      roleCallOptions: options.roleCallOptions,
      maxAttempts,
      maxTurns,
      concurrency,
      callMaxAttempts,
      callRetryDelayMs,
      videoId: options.videoId,
      questionIds: options.questionIds,
      onlyUnjudged,
      generationProfile: options.profile,
      config: {
        mode: "live",
        profile,
        model: sanitizedModel,
        promptDirectory: assets.promptDir,
        inputSchemaVersion: "v3-decoupled-skill-input",
        searchEnabled: Boolean(answerTools?.enableSearch && answerTools.webSearchRunner),
        ...(answerTools?.enableSearch && answerTools.webSearchRunner
          ? { maxSearchCalls: answerTools.maxSearchCalls ?? defaultMaxSearchCallsForProfile(profile) }
          : {}),
      },
      exportPolicy: {
        format: "messages_jsonl",
        training_enabled: assets.rubricReady,
      },
      logger,
      onProgress: options.onProgress,
    });

    return {
      db: dbPath,
      profile,
      trainingEnabled: assets.rubricReady,
      ...summary,
    };
  } finally {
    store.close();
  }
}

// --- 4. Atomic Stage 3 Workflow: Pure SFT Export (DB -> JSONL) ---

export interface SftExportWorkflowOptions {
  readonly dbPath?: string;
  readonly runIds?: number[];
  readonly allFormal?: boolean;
  readonly excludeRunIds?: number[];
  readonly minTurns?: number;
  readonly maxTurns?: number;
  readonly dedup?: DedupPolicy;
  readonly shuffle?: boolean;
  readonly seed?: number;
  readonly outPath: string;
  readonly valOutPath?: string;
  readonly valRatio?: number;
  readonly manifestPath?: string;
  readonly timestamp?: boolean;
  readonly systemPrompt?: string;
  readonly generalizeTools?: boolean;
  readonly negativeToolsRatio?: number;
  /** Declare `web_search` in every exported sample's `tools` array (default true). */
  readonly alwaysDeclareSearch?: boolean;
  readonly signal?: AbortSignal;
}

export async function runSftExportWorkflow(
  options: SftExportWorkflowOptions,
): Promise<Record<string, unknown>> {
  throwIfAborted(options.signal);

  const dbPath = resolve(options.dbPath ?? DEFAULT_MAIN_DB);
  const allFormal = options.allFormal ?? (options.runIds === undefined || options.runIds.length === 0);
  const exportTimestamp = options.timestamp ? formatLocalTimestamp() : undefined;
  const resolveExportPath = (raw: string) =>
    exportTimestamp ? appendTimestampToPath(resolve(raw), exportTimestamp) : resolve(raw);

  const outPath = resolveExportPath(nonEmpty(options.outPath, "--out"));
  const valOutPath = options.valOutPath === undefined
    ? undefined
    : resolveExportPath(nonEmpty(options.valOutPath, "--val-out"));
  const manifestPath = options.manifestPath === undefined
    ? `${outPath}.manifest.json`
    : resolveExportPath(nonEmpty(options.manifestPath, "--manifest"));

  if (options.valRatio !== undefined && valOutPath === undefined) {
    throw new Error("指定 --val-ratio 时必须同时指定 --val-out");
  }
  if (valOutPath !== undefined && options.valRatio === undefined) {
    throw new Error("指定 --val-out 时必须同时指定 --val-ratio");
  }

  resolveAndValidateOutputPlan(
    { outPath, valOutPath, manifestPath },
    protectedDatabaseFiles(dbPath),
  );

  const dedup: DedupPolicy = options.dedup ?? "latest";
  const store = new DataMakerStore(dbPath, { readOnly: true });
  try {
    const merged = store.exportMergedDataset({
      runIds: options.runIds,
      allFormal,
      excludeRunIds: options.excludeRunIds,
      minTurns: options.minTurns,
      maxTurns: options.maxTurns,
      dedup,
      shuffle: Boolean(options.shuffle),
      seed: options.seed,
      valRatio: options.valRatio,
      systemPrompt: options.systemPrompt,
      generalizeTools: options.generalizeTools,
      negativeToolsRatio: options.negativeToolsRatio,
      alwaysDeclareSearch: options.alwaysDeclareSearch,
    });

    const trainJsonl = formatSamplesJsonl(merged.train.map((r) => r.sample));
    const valJsonl = valOutPath === undefined ? undefined : formatSamplesJsonl(merged.val.map((r) => r.sample));
    const valSha256 = valJsonl === undefined ? undefined : sha256Hex(valJsonl);

    const report: Record<string, unknown> = {
      exportedAt: new Date().toISOString(),
      ...(exportTimestamp ? { timestamp: exportTimestamp } : {}),
      db: dbPath,
      mode: allFormal ? "all-formal" : options.runIds && options.runIds.length > 1 ? "runs" : "single-run",
      dedup,
      includedRunIds: merged.includedRunIds,
      countsByRunId: merged.countsByRunId,
      duplicateQuestionsResolved: merged.duplicateQuestionsResolved,
      turnCountDistribution: merged.turnCountDistribution,
      materialCount: merged.materialCount,
      trainMaterialCount: merged.trainMaterialCount,
      valMaterialCount: merged.valMaterialCount,
      exported: merged.train.length,
      trainSamples: merged.train.length,
      valSamples: merged.val.length,
      hasSystemPrompt: options.systemPrompt !== undefined,
      alwaysDeclareSearch: options.alwaysDeclareSearch ?? true,
      shuffled: Boolean(options.shuffle),
      ...(options.seed !== undefined ? { seed: options.seed } : {}),
      out: outPath,
      outSha256: sha256Hex(trainJsonl),
      ...(valOutPath ? { valOut: valOutPath, valSha256 } : {}),
      manifest: manifestPath,
    };

    return await publishOutputFiles({
      files: [
        { path: outPath, content: trainJsonl },
        ...(valOutPath !== undefined && valJsonl !== undefined ? [{ path: valOutPath, content: valJsonl }] : []),
      ],
      manifest: { path: manifestPath, content: report },
      signal: options.signal,
    });
  } finally {
    store.close();
  }
}
