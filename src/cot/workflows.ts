import { sha256Hex } from "../shared/utils.js";
import { resolve } from "node:path";
import type { PiClient } from "../engine/index.js";
import { combineSignals, throwIfAborted } from "../shared/cancellation.js";
import { writeOutputFile } from "../shared/cli-helpers.js";
import { protectedSftFiles, resolveAndValidateOutputPlan } from "../shared/output-plan.js";
import { publishOutputFiles } from "../shared/output-publication.js";
import { DEFAULT_MAIN_DB } from "../shared/paths.js";
import {
  DEFAULT_CALL_MAX_ATTEMPTS,
  DEFAULT_CALL_RETRY_DELAY_MS,
  validateCallMaxAttempts,
  validateCallRetryDelayMs,
} from "../shared/retry.js";
import { nonEmpty, validateConcurrency, validateMaxTurns } from "../shared/schema.js";
import type { DedupPolicy } from "../shared/types.js";
import {
  createCotClient,
  loadCotAssets,
  readCotEngineConfigs,
} from "./assets.js";
import { runCotBackfill, selectStratifiedTurns } from "./backfill.js";
import {
  DEFAULT_COT_CHECK_CONFIG,
  parseProfileFilter,
  type CotCheckConfig,
  type ProfileFilter,
  type ThinkTier,
} from "./checks.js";
import {
  buildCotExportDataset,
  buildCotExportManifest,
  formatCotJsonl,
  formatReviewMarkdown,
  type CotExportFormat,
} from "./export.js";
import { CotStore, type CandidateTurnQueryOptions, type CotStatusSummary } from "./store.js";

export interface CotQueryFilterOptions {
  runIds?: number[];
  excludeRunIds?: number[];
  profile?: ProfileFilter;
  tiers?: ThinkTier[];
  dedup?: DedupPolicy;
  minTurns?: number;
  maxTurns?: number;
}

function buildQueryOptions(filter: CotQueryFilterOptions): CandidateTurnQueryOptions {
  const dedup: DedupPolicy = filter.dedup ?? "latest";
  if (dedup !== "latest" && dedup !== "earliest" && dedup !== "error") {
    throw new Error("--dedup 必须为 latest、earliest 或 error");
  }
  const profile = filter.profile !== undefined ? parseProfileFilter(filter.profile, "--profile") : "all";
  const minTurns = filter.minTurns !== undefined ? validateMaxTurns(filter.minTurns) : undefined;
  const maxTurns = filter.maxTurns !== undefined ? validateMaxTurns(filter.maxTurns) : undefined;
  return {
    allFormal: filter.runIds === undefined,
    runIds: filter.runIds,
    excludeRunIds: filter.excludeRunIds,
    profile,
    tiers: filter.tiers,
    dedup,
    minTurns,
    maxTurns,
  };
}

export async function writeCotReviewFile(
  store: CotStore,
  reviewMdPath: string,
  cotRunId?: number,
): Promise<{ reviewMd: string; reviewRunId: number; reviewTraceCount: number }> {
  resolveAndValidateOutputPlan({ reviewMdPath }, protectedSftFiles(store.databasePath));
  const targetRunId = cotRunId ?? store.getLatestCotRunId();
  if (targetRunId === undefined) {
    throw new Error("库中尚无 cot_runs 记录，无法生成审阅稿");
  }
  const run = store.getCotRun(targetRunId);
  if (!run) {
    throw new Error(`未找到 cot_run_id=${targetRunId}`);
  }
  const traces = store.queryRunTracesWithContext(targetRunId);
  const reviewMd = formatReviewMarkdown(run, traces);
  const resolvedPath = await writeOutputFile(nonEmpty(reviewMdPath, "--review-md"), reviewMd);
  return { reviewMd: resolvedPath, reviewRunId: targetRunId, reviewTraceCount: traces.length };
}

export async function writeCotExportFiles(
  store: CotStore,
  input: {
    dbPath: string;
    signal?: AbortSignal;
    queryOptions: CandidateTurnQueryOptions;
    cotRunId?: number;
    combo?: string;
    outPath: string;
    valOutPath?: string;
    valRatio?: number;
    manifestPath?: string;
    format?: CotExportFormat;
    expandTurns?: boolean;
    systemPrompt?: string;
    shuffle?: boolean;
    seed?: number;
    generalizeTools?: boolean;
    negativeToolsRatio?: number;
    alwaysDeclareSearch?: boolean;
  },
): Promise<Record<string, unknown>> {
  throwIfAborted(input.signal);
  const format: CotExportFormat = input.format ?? "inline";
  if (format !== "reasoning_content" && format !== "inline") {
    throw new Error("--format 必须为 reasoning_content 或 inline");
  }
  if ((input.valOutPath !== undefined) !== (input.valRatio !== undefined)) {
    throw new Error("--val-out 与 --val-ratio 必须成对指定");
  }

  const paths = resolveAndValidateOutputPlan({
    outPath: input.outPath,
    valOutPath: input.valOutPath,
    manifestPath: input.manifestPath ?? `${resolve(input.outPath)}.manifest.json`,
  }, protectedSftFiles(store.databasePath, input.dbPath));

  const exportResult = buildCotExportDataset(store, {
    ...input.queryOptions,
    cotRunId: input.cotRunId,
    combo: input.combo,
    expandTurns: input.expandTurns ?? true,
    format,
    systemPrompt: input.systemPrompt,
    shuffle: Boolean(input.shuffle),
    seed: input.seed,
    valRatio: input.valRatio,
    generalizeTools: input.generalizeTools,
    negativeToolsRatio: input.negativeToolsRatio,
    alwaysDeclareSearch: input.alwaysDeclareSearch,
  });

  const trainJsonl = formatCotJsonl(exportResult.train.map((r) => r.sample));
  const outPath = paths.outPath;
  const valOutPath = paths.valOutPath;
  const valJsonl = valOutPath === undefined ? undefined : formatCotJsonl(exportResult.val.map((r) => r.sample));

  const manifest = buildCotExportManifest({
    dbPath: input.dbPath,
    outPath,
    trainJsonl,
    valOutPath,
    valJsonl,
    cotRunId: input.cotRunId,
    combo: input.combo,
    hasSystemPrompt: input.systemPrompt !== undefined,
    shuffled: Boolean(input.shuffle),
    seed: input.seed,
    result: exportResult,
  });

  return await publishOutputFiles({
    files: [
      { path: outPath, content: trainJsonl },
      ...(valOutPath !== undefined && valJsonl !== undefined ? [{ path: valOutPath, content: valJsonl }] : []),
    ],
    manifest: { path: paths.manifestPath, content: manifest },
    signal: input.signal,
  });
}

export function getCotStatus(
  options: CotQueryFilterOptions & { dbPath?: string } = {},
): CotStatusSummary & { db: string } {
  const dbPath = resolve(options.dbPath ?? DEFAULT_MAIN_DB);
  const queryOptions = buildQueryOptions(options);
  const store = new CotStore(dbPath, { readOnly: true });
  try {
    return {
      db: dbPath,
      ...store.getStatusSummary(queryOptions),
    };
  } finally {
    store.close();
  }
}

export interface CotExportWorkflowOptions extends CotQueryFilterOptions {
  signal?: AbortSignal;
  dbPath?: string;
  cotRunId?: number;
  outPath?: string;
  valOutPath?: string;
  valRatio?: number;
  manifestPath?: string;
  reviewMdPath?: string;
  format?: CotExportFormat;
  expandTurns?: boolean;
  systemPrompt?: string;
  shuffle?: boolean;
  seed?: number;
  generalizeTools?: boolean;
  negativeToolsRatio?: number;
  alwaysDeclareSearch?: boolean;
}

export async function runCotExportWorkflow(
  options: CotExportWorkflowOptions,
): Promise<Record<string, unknown>> {
  throwIfAborted(options.signal);
  if (options.outPath === undefined && options.reviewMdPath === undefined) {
    throw new Error("至少需要指定 --out 或 --review-md");
  }
  const dbPath = resolve(options.dbPath ?? DEFAULT_MAIN_DB);
  const queryOptions = buildQueryOptions(options);
  if ((options.valOutPath !== undefined) !== (options.valRatio !== undefined)) {
    throw new Error("--val-out 与 --val-ratio 必须成对指定");
  }
  resolveAndValidateOutputPlan({
    outPath: options.outPath,
    valOutPath: options.valOutPath,
    manifestPath: options.manifestPath ?? (options.outPath !== undefined ? `${resolve(options.outPath)}.manifest.json` : undefined),
    reviewMdPath: options.reviewMdPath,
  }, protectedSftFiles(dbPath));

  const store = new CotStore(dbPath, { readOnly: true });
  try {
    const report: Record<string, unknown> = { db: dbPath, mode: "export" };
    if (options.outPath !== undefined) {
      report.export = await writeCotExportFiles(store, {
        dbPath,
        signal: options.signal,
        queryOptions,
        cotRunId: options.cotRunId,
        outPath: options.outPath,
        valOutPath: options.valOutPath,
        valRatio: options.valRatio,
        manifestPath: options.manifestPath,
        format: options.format,
        expandTurns: options.expandTurns,
        systemPrompt: options.systemPrompt,
        shuffle: options.shuffle,
        seed: options.seed,
        generalizeTools: options.generalizeTools,
        negativeToolsRatio: options.negativeToolsRatio,
        alwaysDeclareSearch: options.alwaysDeclareSearch,
      });
    }
    if (options.reviewMdPath !== undefined) {
      Object.assign(report, await writeCotReviewFile(store, options.reviewMdPath, options.cotRunId));
    }
    return report;
  } finally {
    store.close();
  }
}

export interface CotBackfillWorkflowOptions extends CotQueryFilterOptions {
  signal?: AbortSignal;
  dbPath?: string;
  onlyMissing?: boolean;
  limit?: number;
  stratified?: boolean;
  seed?: number;
  concurrency?: number;
  maxRewrites?: number;
  noLlmJudge?: boolean;
  callMaxAttempts?: number;
  callRetryDelayMs?: number;
  writerThinking?: string;
  judgeThinking?: string;
  maxChars?: number;
  maxVerbatimRun?: number;
  writerSkillPath?: string;
  judgeSkillPath?: string;
  promptsDir?: string;
  reviewMdPath?: string;
  exportOutPath?: string;
  valOutPath?: string;
  valRatio?: number;
  manifestPath?: string;
  format?: CotExportFormat;
  expandTurns?: boolean;
  shuffle?: boolean;
  systemPrompt?: string;
  generalizeTools?: boolean;
  negativeToolsRatio?: number;
  alwaysDeclareSearch?: boolean;
  client?: PiClient;
  onProgress?: (line: string) => void;
}

export async function runCotBackfillWorkflow(
  options: CotBackfillWorkflowOptions = {},
): Promise<Record<string, unknown>> {
  throwIfAborted(options.signal);
  const dbPath = resolve(options.dbPath ?? DEFAULT_MAIN_DB);
  const queryOptions = buildQueryOptions(options);
  const concurrency = validateConcurrency(options.concurrency ?? 10);
  const maxRewrites = options.maxRewrites ?? 6;
  const callMaxAttempts = validateCallMaxAttempts(options.callMaxAttempts ?? DEFAULT_CALL_MAX_ATTEMPTS);
  const callRetryDelayMs = validateCallRetryDelayMs(options.callRetryDelayMs ?? DEFAULT_CALL_RETRY_DELAY_MS);
  const useLlmJudge = !options.noLlmJudge;

  if (options.exportOutPath !== undefined && (options.valOutPath !== undefined) !== (options.valRatio !== undefined)) {
    throw new Error("--val-out 与 --val-ratio 必须成对指定");
  }
  resolveAndValidateOutputPlan({
    exportOutPath: options.exportOutPath,
    valOutPath: options.valOutPath,
    manifestPath: options.manifestPath ?? (options.exportOutPath !== undefined ? `${resolve(options.exportOutPath)}.manifest.json` : undefined),
    reviewMdPath: options.reviewMdPath,
  }, protectedSftFiles(dbPath));

  const checkConfig: CotCheckConfig = {
    maxChars: options.maxChars ?? DEFAULT_COT_CHECK_CONFIG.maxChars,
    maxVerbatimRun: options.maxVerbatimRun ?? DEFAULT_COT_CHECK_CONFIG.maxVerbatimRun,
  };

  const assets = await loadCotAssets({
    promptsDir: options.promptsDir,
    writerSkillPath: options.writerSkillPath,
    judgeSkillPath: options.judgeSkillPath,
    useLlmJudge,
  });

  const engineConfigs = readCotEngineConfigs({
    ...process.env,
    ...(options.writerThinking ? { COT_THINKING_LEVEL: options.writerThinking } : {}),
    ...(options.judgeThinking ? { COT_JUDGE_THINKING_LEVEL: options.judgeThinking } : {}),
  });
  const client = options.client ?? createCotClient(engineConfigs);

  throwIfAborted(options.signal);
  const store = new CotStore(dbPath);
  const taskSignal = combineSignals(options.signal, store.signal);
  try {
    throwIfAborted(taskSignal);
    const recovered = store.recoverInterruptedRuns();
    const combo = sha256Hex(JSON.stringify([
      assets.prompts, assets.skills.writer.sha256, assets.skills.judge?.sha256, checkConfig,
    ]));
    const useCombo = store.production || options.writerSkillPath || options.judgeSkillPath || options.promptsDir;
    const allCandidates = store.queryCandidateTurns({
      missingAgainstCombo: useCombo ? combo : undefined,
      ...queryOptions,
      onlyMissing: Boolean(options.onlyMissing),
    });

    const selectedCandidates = options.limit !== undefined
      ? (options.stratified
          ? selectStratifiedTurns(allCandidates, options.limit, options.seed ?? 42)
          : allCandidates.slice(0, options.limit))
      : allCandidates;

    const exportResults = (outPath: string, cotRunId?: number) =>
      writeCotExportFiles(store, {
        dbPath,
        signal: taskSignal,
        queryOptions,
        cotRunId,
        combo: options.onlyMissing && useCombo ? combo : undefined,
        outPath,
        valOutPath: options.valOutPath,
        valRatio: options.valRatio,
        manifestPath: options.manifestPath,
        format: options.format,
        expandTurns: options.expandTurns,
        systemPrompt: options.systemPrompt,
        shuffle: options.shuffle,
        seed: options.seed,
        generalizeTools: options.generalizeTools,
        negativeToolsRatio: options.negativeToolsRatio,
        alwaysDeclareSearch: options.alwaysDeclareSearch,
      });

    if (selectedCandidates.length === 0) {
      return {
        db: dbPath,
        recovered,
        selectedTurns: 0,
        ...(options.onlyMissing && options.exportOutPath !== undefined
          ? { export: await exportResults(options.exportOutPath) }
          : {}),
        message: "没有待补写的通过对话轮次",
      };
    }

    const backfill = await runCotBackfill({
      store,
      signal: taskSignal,
      candidates: selectedCandidates,
      writerPrompt: assets.prompts.writer,
      writerSkill: assets.skills.writer,
      judgePrompt: useLlmJudge ? assets.prompts.judge : undefined,
      judgeSkill: useLlmJudge ? assets.skills.judge : undefined,
      client,
      writerModel: engineConfigs.writer.endpoint.modelId,
      judgeModel: useLlmJudge ? engineConfigs.judge.endpoint.modelId : null,
      checkConfig,
      maxRewrites,
      concurrency,
      callMaxAttempts,
      callRetryDelayMs,
      configSnapshot: {
        combo,
        writerBaseUrl: engineConfigs.writer.endpoint.baseUrl,
        writerThinkingLevel: engineConfigs.writer.thinkingLevel,
        ...(useLlmJudge
          ? { judgeBaseUrl: engineConfigs.judge.endpoint.baseUrl, judgeThinkingLevel: engineConfigs.judge.thinkingLevel }
          : {}),
        stratified: Boolean(options.stratified),
        onlyMissing: Boolean(options.onlyMissing),
        profile: queryOptions.profile,
        ...(queryOptions.tiers ? { tiers: queryOptions.tiers } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        ...(options.seed !== undefined ? { seed: options.seed } : {}),
      },
      onProgress: ({ completed, total, turn, decision }) => {
        options.onProgress?.(
          `[cot ${completed}/${total}] result=${turn.resultId} turn=${turn.turnNo}/${turn.turnCount} profile=${turn.sourceProfile} tier=${turn.lengthTier} -> ${decision}\n`,
        );
      },
    });

    throwIfAborted(taskSignal);
    const summary: Record<string, unknown> = {
      db: dbPath,
      recovered,
      cotRunId: backfill.cotRunId,
      writerModel: engineConfigs.writer.endpoint.modelId,
      judgeModel: useLlmJudge ? engineConfigs.judge.endpoint.modelId : null,
      selectedTurns: backfill.selectedTurns,
      stats: backfill.stats,
    };

    if (options.exportOutPath !== undefined) {
      summary.export = await exportResults(options.exportOutPath, options.onlyMissing ? undefined : backfill.cotRunId);
    }

    if (options.reviewMdPath !== undefined) {
      const reviewInfo = await writeCotReviewFile(store, options.reviewMdPath, backfill.cotRunId);
      throwIfAborted(taskSignal);
      summary.reviewMd = reviewInfo.reviewMd;
    }

    return summary;
  } finally {
    store.close();
  }
}
