import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { DEFAULT_WEIMINGZI_CORPUS_DB } from "../shared/paths.js";
import { nowIso } from "../shared/utils.js";
import {
  classifyCorpusDocuments,
  type CleanBatchSummary,
  type CleanClassification,
} from "./clean.js";
import { clusterAndDedupDocs } from "./cluster.js";
import {
  fetchWeimingziRelease,
  type FetchLike,
  type FetchReleaseResult,
} from "./release.js";
import { readPolishedSourceDocs } from "./source-reader.js";
import { WeimingziCorpusStore } from "./store.js";
import {
  DEFAULT_WEIMINGZI_RELEASE_REPO,
  DEFAULT_WEIMINGZI_RELEASE_TAG,
  type ClusterEdge,
  type ClusterSummary,
  type ClusteredDoc,
  type ClusteringStats,
  type CorpusDocumentRecord,
  type CorpusStatusSummary,
} from "./types.js";

export interface CommonWeimingziSourceOptions {
  /** Local extracted release dir or archive root; if omitted, auto-fetches from GitHub Release cache. */
  readonly sourceDir?: string;
  readonly polishedDbPath?: string;
  readonly repo?: string;
  readonly tag?: string;
  readonly cacheDir?: string;
  readonly forceFetch?: boolean;
  readonly fetchFn?: FetchLike;
  readonly env?: NodeJS.ProcessEnv;
  readonly groups?: readonly string[];
  readonly statuses?: readonly string[];
  readonly videoIds?: readonly string[];
  readonly verifySha256?: boolean;
  /** Whether to mark exact/near/contained duplicates as kept=false (clusters are always built). Default: true. */
  readonly dedup?: boolean;
  readonly onProgress?: (message: string) => void;
}

export interface PlanWeimingziIngestOptions extends CommonWeimingziSourceOptions {
  readonly manifestOutPath?: string;
}

export interface PlanWeimingziIngestResult {
  readonly action: "plan";
  readonly sourceDir: string;
  readonly release?: {
    readonly repo: string;
    readonly tag: string;
    readonly downloadedAssets: string[];
    readonly reusedAssets: string[];
    readonly reusedExtraction: boolean;
  };
  readonly stats: ClusteringStats;
  readonly byGroup: Record<string, { total: number; kept: number; deduped: number }>;
  readonly byStatus: Record<string, { total: number; kept: number; deduped: number }>;
  readonly manifestPath?: string;
  readonly docs: ClusteredDoc[];
  readonly clusters: ClusterSummary[];
  readonly edges: ClusterEdge[];
}

export interface RunWeimingziIngestOptions extends CommonWeimingziSourceOptions {
  /** Standalone neutral corpus SQLite path (default `data/weimingzi-corpus.sqlite`). */
  readonly corpusDbPath?: string;
  readonly dryRun?: boolean;
  readonly manifestOutPath?: string;
}

export interface RunWeimingziIngestResult {
  readonly action: "run";
  readonly dryRun: boolean;
  readonly corpusDbPath: string;
  readonly sourceDir: string;
  readonly release?: {
    readonly repo: string;
    readonly tag: string;
    readonly downloadedAssets: string[];
    readonly reusedAssets: string[];
    readonly reusedExtraction: boolean;
  };
  readonly stats: ClusteringStats;
  readonly byGroup: Record<string, { total: number; kept: number; deduped: number }>;
  readonly byStatus: Record<string, { total: number; kept: number; deduped: number }>;
  readonly runId?: number;
  readonly insertedDocs: number;
  readonly updatedDocs: number;
  readonly unchangedDocs: number;
  readonly deletedDocs: number;
  readonly savedEdges: number;
  readonly manifestPath?: string;
}

export type WeimingziCorpusStatusResult =
  | { readonly exists: false; readonly dbPath: string }
  | ({ readonly exists: true } & CorpusStatusSummary);

async function atomicWriteText(outPath: string, content: string): Promise<void> {
  const abs = resolve(outPath);
  await mkdir(dirname(abs), { recursive: true });
  const tmpPath = `${abs}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpPath, content, "utf8");
  await rename(tmpPath, abs);
}

async function resolveAndCluster(
  options: CommonWeimingziSourceOptions,
): Promise<{
  sourceDir: string;
  fetched?: FetchReleaseResult;
  docs: ClusteredDoc[];
  clusters: ClusterSummary[];
  edges: ClusterEdge[];
  stats: ClusteringStats;
  byGroup: Record<string, { total: number; kept: number; deduped: number }>;
  byStatus: Record<string, { total: number; kept: number; deduped: number }>;
}> {
  let sourceDir: string;
  let fetched: FetchReleaseResult | undefined;

  if (options.sourceDir) {
    sourceDir = resolve(options.sourceDir);
  } else {
    fetched = await fetchWeimingziRelease({
      repo: options.repo ?? DEFAULT_WEIMINGZI_RELEASE_REPO,
      tag: options.tag ?? DEFAULT_WEIMINGZI_RELEASE_TAG,
      cacheDir: options.cacheDir,
      force: options.forceFetch,
      fetchFn: options.fetchFn,
      env: options.env,
      onProgress: options.onProgress,
    });
    sourceDir = fetched.extractedDir;
  }

  options.onProgress?.(`[ingest] 读取并校验文稿（${sourceDir}）...`);
  const rawDocs = await readPolishedSourceDocs({
    sourceDir,
    dbPath: options.polishedDbPath,
    groups: options.groups,
    statuses: options.statuses,
    videoIds: options.videoIds,
    verifySha256: options.verifySha256,
  });

  options.onProgress?.(`[ingest] 聚类与去重（${rawDocs.length} 篇）...`);
  const clustered = clusterAndDedupDocs(rawDocs, { dedup: options.dedup });

  const byGroup: Record<string, { total: number; kept: number; deduped: number }> = {};
  const byStatus: Record<string, { total: number; kept: number; deduped: number }> = {};
  for (const item of clustered.docs) {
    const g = (byGroup[item.doc.sourceGroup] ??= { total: 0, kept: 0, deduped: 0 });
    g.total++;
    if (item.kept) g.kept++;
    else g.deduped++;

    const s = (byStatus[item.doc.status] ??= { total: 0, kept: 0, deduped: 0 });
    s.total++;
    if (item.kept) s.kept++;
    else s.deduped++;
  }

  return {
    sourceDir,
    fetched,
    docs: clustered.docs,
    clusters: clustered.clusters,
    edges: clustered.edges,
    stats: clustered.stats,
    byGroup,
    byStatus,
  };
}

function buildAuditManifest(input: {
  corpusDbPath?: string;
  sourceDir: string;
  fetched?: FetchReleaseResult;
  stats: ClusteringStats;
  byGroup: Record<string, { total: number; kept: number; deduped: number }>;
  byStatus: Record<string, { total: number; kept: number; deduped: number }>;
  docs: readonly ClusteredDoc[];
  clusters: readonly ClusterSummary[];
  batch?: {
    runId: number;
    insertedDocs: number;
    updatedDocs: number;
    unchangedDocs: number;
    deletedDocs: number;
    savedEdges: number;
  };
}): Record<string, unknown> {
  return {
    generatedAt: nowIso(),
    ...(input.corpusDbPath ? { corpusDbPath: input.corpusDbPath } : {}),
    sourceDir: input.sourceDir,
    release: input.fetched ? { repo: input.fetched.repo, tag: input.fetched.tag } : null,
    stats: input.stats,
    byGroup: input.byGroup,
    byStatus: input.byStatus,
    ...(input.batch ? { batch: input.batch } : {}),
    dedupedDocs: input.docs
      .filter((d) => !d.kept)
      .map((d) => ({
        videoId: d.doc.videoId,
        sourceGroup: d.doc.sourceGroup,
        status: d.doc.status,
        outputChars: d.doc.outputChars,
        clusterId: d.clusterId,
        reason: d.dedupeReason,
        duplicateOfVideoId: d.duplicateOfVideoId,
      })),
    clusters: input.clusters,
  };
}

export async function fetchWeimingziReleaseWorkflow(options: {
  repo?: string;
  tag?: string;
  cacheDir?: string;
  force?: boolean;
  fetchFn?: FetchLike;
  env?: NodeJS.ProcessEnv;
  onProgress?: (message: string) => void;
} = {}): Promise<FetchReleaseResult> {
  return fetchWeimingziRelease(options);
}

export async function planWeimingziIngestWorkflow(
  options: PlanWeimingziIngestOptions = {},
): Promise<PlanWeimingziIngestResult> {
  const planned = await resolveAndCluster(options);

  let manifestPath: string | undefined;
  if (options.manifestOutPath) {
    manifestPath = resolve(options.manifestOutPath);
    const manifest = buildAuditManifest(planned);
    await atomicWriteText(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  }

  return {
    action: "plan",
    sourceDir: planned.sourceDir,
    ...(planned.fetched
      ? {
          release: {
            repo: planned.fetched.repo,
            tag: planned.fetched.tag,
            downloadedAssets: planned.fetched.downloadedAssets,
            reusedAssets: planned.fetched.reusedAssets,
            reusedExtraction: planned.fetched.reusedExtraction,
          },
        }
      : {}),
    stats: planned.stats,
    byGroup: planned.byGroup,
    byStatus: planned.byStatus,
    ...(manifestPath ? { manifestPath } : {}),
    docs: planned.docs,
    clusters: planned.clusters,
    edges: planned.edges,
  };
}

/**
 * Ingests `weimingzi` polished release documents 1:1 into the standalone neutral corpus
 * database (`data/weimingzi-corpus.sqlite`), keeping all downstream pipelines (`sft`, `eval`,
 * `cot`, etc.) completely untouched.
 */
export async function runWeimingziIngestWorkflow(
  options: RunWeimingziIngestOptions = {},
): Promise<RunWeimingziIngestResult> {
  const corpusDbPath = resolve(options.corpusDbPath ?? DEFAULT_WEIMINGZI_CORPUS_DB);
  const dryRun = Boolean(options.dryRun);
  const planned = await resolveAndCluster(options);

  let runId: number | undefined;
  let insertedDocs = 0;
  let updatedDocs = 0;
  let unchangedDocs = 0;
  let deletedDocs = 0;
  let savedEdges = 0;

  const isFiltered = Boolean(
    (options.groups && options.groups.length > 0) ||
      (options.statuses && options.statuses.length > 0) ||
      (options.videoIds && options.videoIds.length > 0),
  );
  const pruneMissing = !isFiltered && planned.fetched?.manifest.release_type !== "delta";

  if (!dryRun) {
    options.onProgress?.(`[ingest] 写入独立语料底库 ${corpusDbPath}（${planned.docs.length} 篇）...`);
    const store = new WeimingziCorpusStore(corpusDbPath);
    try {
      const saved = store.saveIngestBatch({
        sourceRepo: planned.fetched?.repo ?? options.repo ?? null,
        sourceTag: planned.fetched?.tag ?? options.tag ?? null,
        sourceDir: planned.sourceDir,
        dedupEnabled: planned.stats.dedupEnabled,
        totalClusters: planned.stats.totalClusters,
        docs: planned.docs,
        edges: planned.edges,
        pruneMissing,
      });
      const integrity = store.checkIntegrity();
      if (!integrity.ok) {
        throw new Error(`语料底库完整性校验失败：${JSON.stringify(integrity)}`);
      }
      runId = saved.runId;
      insertedDocs = saved.insertedDocs;
      updatedDocs = saved.updatedDocs;
      unchangedDocs = saved.unchangedDocs;
      deletedDocs = saved.deletedDocs;
      savedEdges = saved.savedEdges;
    } finally {
      store.close();
    }
  }

  let manifestPath: string | undefined;
  if (options.manifestOutPath) {
    manifestPath = resolve(options.manifestOutPath);
    if (!dryRun) {
      const manifest = buildAuditManifest({
        ...planned,
        corpusDbPath,
        ...(runId !== undefined
          ? {
              batch: {
                runId,
                insertedDocs,
                updatedDocs,
                unchangedDocs,
                deletedDocs,
                savedEdges,
              },
            }
          : {}),
      });
      await atomicWriteText(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    }
  }

  return {
    action: "run",
    dryRun,
    corpusDbPath,
    sourceDir: planned.sourceDir,
    ...(planned.fetched
      ? {
          release: {
            repo: planned.fetched.repo,
            tag: planned.fetched.tag,
            downloadedAssets: planned.fetched.downloadedAssets,
            reusedAssets: planned.fetched.reusedAssets,
            reusedExtraction: planned.fetched.reusedExtraction,
          },
        }
      : {}),
    stats: planned.stats,
    byGroup: planned.byGroup,
    byStatus: planned.byStatus,
    ...(runId !== undefined ? { runId } : {}),
    insertedDocs,
    updatedDocs,
    unchangedDocs,
    deletedDocs,
    savedEdges,
    ...(manifestPath ? { manifestPath } : {}),
  };
}

export function getWeimingziCorpusStatusWorkflow(options: {
  corpusDbPath?: string;
} = {}): WeimingziCorpusStatusResult {
  const dbPath = resolve(options.corpusDbPath ?? DEFAULT_WEIMINGZI_CORPUS_DB);
  if (!existsSync(dbPath)) {
    return { exists: false, dbPath };
  }
  const store = new WeimingziCorpusStore(dbPath, { readOnly: true });
  try {
    return { exists: true, ...store.getStatus() };
  } finally {
    store.close();
  }
}

export interface CleanWeimingziCorpusOptions {
  /** Standalone neutral corpus SQLite path (default `data/weimingzi-corpus.sqlite`). */
  readonly corpusDbPath?: string;
  /** Preview rule results without writing to SQLite. */
  readonly dryRun?: boolean;
  /** Optional Markdown (`.md`) or JSON (`.json`) audit report path. */
  readonly reportOutPath?: string;
  readonly onProgress?: (message: string) => void;
}

export interface CleanWeimingziCorpusResult {
  readonly action: "clean";
  readonly dryRun: boolean;
  readonly corpusDbPath: string;
  readonly summary: CleanBatchSummary;
  readonly updatedDocs: number;
  readonly unchangedDocs: number;
  readonly reportPath?: string;
}

interface CleanReportRow {
  readonly docId: number;
  readonly videoId: string;
  readonly docKind: CleanClassification["docKind"];
  readonly excludeReason: CleanClassification["excludeReason"];
  readonly bodyChars: number;
  readonly title: string;
}

function formatCleanReportMarkdown(
  corpusDbPath: string,
  dryRun: boolean,
  summary: CleanBatchSummary,
  excluded: readonly CleanReportRow[],
  notices: readonly CleanReportRow[],
): string {
  const lines: string[] = [
    "# weimingzi-corpus 清洗标注报告",
    "",
    `- 生成时间：${nowIso()}`,
    `- 目标底库：\`${corpusDbPath}\``,
    `- 模式：${dryRun ? "dry-run（未写库）" : "正式写入（保留全部原文，仅更新 doc_kind / usable / exclude_reason）"}`,
    `- 统计：总计 ${summary.totalDocs} | 可用 ${summary.usableDocs}（lecture=${summary.byDocKind.lecture - summary.byExcludeReason.duplicate}, notice=${summary.byDocKind.notice}）| 排除 ${summary.excludedDocs}（music=${summary.byExcludeReason.music}, duplicate=${summary.byExcludeReason.duplicate}, empty=${summary.byExcludeReason.empty}）`,
    "",
    `## 已排除文稿（usable=0，共 ${excluded.length} 篇）`,
    "",
    "| doc_id | video_id | doc_kind | exclude_reason | body_chars | title |",
    "| ---: | :--- | :--- | :--- | ---: | :--- |",
    ...excluded.map(
      (r) =>
        `| ${r.docId} | \`${r.videoId}\` | \`${r.docKind}\` | \`${r.excludeReason ?? ""}\` | ${r.bodyChars} | ${r.title.replace(/\|/g, "\\|")} |`,
    ),
    "",
    `## 公告/运营类文稿（usable=1, doc_kind=notice，共 ${notices.length} 篇）`,
    "",
    "| doc_id | video_id | body_chars | title |",
    "| ---: | :--- | ---: | :--- |",
    ...notices.map(
      (r) => `| ${r.docId} | \`${r.videoId}\` | ${r.bodyChars} | ${r.title.replace(/\|/g, "\\|")} |`,
    ),
    "",
  ];
  return lines.join("\n");
}

/**
 * Pure programmatic rule-based cleaner for `data/weimingzi-corpus.sqlite`.
 * Never deletes rows or duplicates transcript text — only updates `doc_kind`, `usable`,
 * and `exclude_reason` on `documents`.
 */
export async function cleanWeimingziCorpusWorkflow(
  options: CleanWeimingziCorpusOptions = {},
): Promise<CleanWeimingziCorpusResult> {
  const corpusDbPath = resolve(options.corpusDbPath ?? DEFAULT_WEIMINGZI_CORPUS_DB);
  const dryRun = Boolean(options.dryRun);

  if (!existsSync(corpusDbPath)) {
    throw new Error(
      `独立语料底库不存在：${corpusDbPath}（请先运行 npm run ingest -- weimingzi run 入库）`,
    );
  }

  let docs: CorpusDocumentRecord[];
  let results: CleanClassification[];
  let summary: CleanBatchSummary;
  let updatedDocs = 0;
  let unchangedDocs = 0;

  const store = new WeimingziCorpusStore(corpusDbPath, { readOnly: dryRun });
  try {
    docs = store.listDocuments();
    options.onProgress?.(`[ingest clean] 规则分类标注（${docs.length} 篇${dryRun ? "，dry-run" : ""}）...`);
    const classified = classifyCorpusDocuments(docs);
    results = classified.results;
    summary = classified.summary;

    if (!dryRun) {
      const saved = store.saveCleaningResults(results);
      updatedDocs = saved.updatedDocs;
      unchangedDocs = saved.unchangedDocs;
      const integrity = store.checkIntegrity();
      if (!integrity.ok) {
        throw new Error(`语料底库完整性校验失败：${JSON.stringify(integrity)}`);
      }
    }
  } finally {
    store.close();
  }

  let reportPath: string | undefined;
  if (options.reportOutPath) {
    reportPath = resolve(options.reportOutPath);
    const docById = new Map(docs.map((d) => [d.id, d]));
    const excluded: CleanReportRow[] = [];
    const notices: CleanReportRow[] = [];
    for (const r of results) {
      const d = docById.get(r.docId);
      if (!d) continue;
      const row: CleanReportRow = {
        docId: d.id,
        videoId: d.videoId,
        docKind: r.docKind,
        excludeReason: r.excludeReason,
        bodyChars: r.bodyChars,
        title: d.title,
      };
      if (!r.usable) excluded.push(row);
      else if (r.docKind === "notice") notices.push(row);
    }
    const content = reportPath.toLowerCase().endsWith(".md")
      ? formatCleanReportMarkdown(corpusDbPath, dryRun, summary, excluded, notices)
      : JSON.stringify({ generatedAt: nowIso(), corpusDbPath, dryRun, summary, excluded, notices }, null, 2) +
        "\n";
    await atomicWriteText(reportPath, content);
  }

  return {
    action: "clean",
    dryRun,
    corpusDbPath,
    summary,
    updatedDocs,
    unchangedDocs,
    ...(reportPath ? { reportPath } : {}),
  };
}
