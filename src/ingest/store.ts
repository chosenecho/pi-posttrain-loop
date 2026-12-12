import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TaskSession } from "../shared/task-store.js";
import { nowIso } from "../shared/utils.js";
import { normalizeCorpusText, type CleanClassification } from "./clean.js";
import type {
  ClusterEdge,
  ClusteredDoc,
  CorpusCleaningSummary,
  CorpusDocumentRecord,
  CorpusIngestRunRecord,
  CorpusStatusSummary,
  DedupeReason,
  DocKind,
  ExcludeReason,
} from "./types.js";

export const CORPUS_SCHEMA_VERSION = "4";

const CORPUS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS corpus_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ingest_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_repo TEXT,
  source_tag TEXT,
  source_dir TEXT NOT NULL,
  total_docs INTEGER NOT NULL DEFAULT 0,
  total_clusters INTEGER NOT NULL DEFAULT 0,
  kept_docs INTEGER NOT NULL DEFAULT 0,
  deduped_docs INTEGER NOT NULL DEFAULT 0,
  inserted_docs INTEGER NOT NULL DEFAULT 0,
  updated_docs INTEGER NOT NULL DEFAULT 0,
  unchanged_docs INTEGER NOT NULL DEFAULT 0,
  deleted_docs INTEGER NOT NULL DEFAULT 0,
  dedup_enabled INTEGER NOT NULL CHECK(dedup_enabled IN (0, 1)),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed'))
);

CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_group TEXT NOT NULL,
  video_id TEXT NOT NULL,
  video_key TEXT NOT NULL,
  upload_date TEXT,
  title TEXT NOT NULL,
  source_url TEXT,
  duration_sec REAL,
  part_count INTEGER NOT NULL DEFAULT 1,
  source_path TEXT NOT NULL,
  source_status TEXT NOT NULL,
  output_chars INTEGER NOT NULL,
  output_bytes INTEGER NOT NULL,
  output_sha256 TEXT NOT NULL,
  audit_high INTEGER NOT NULL DEFAULT 0,
  revision_failed INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  cluster_id TEXT NOT NULL,
  cluster_key TEXT NOT NULL,
  kept INTEGER NOT NULL CHECK(kept IN (0, 1)),
  dedupe_reason TEXT CHECK(dedupe_reason IS NULL OR dedupe_reason IN ('exact_duplicate', 'near_duplicate', 'contained_clip')),
  duplicate_of_video_id TEXT,
  doc_kind TEXT CHECK(doc_kind IS NULL OR doc_kind IN ('lecture', 'notice', 'music', 'invalid')),
  usable INTEGER CHECK(usable IS NULL OR usable IN (0, 1)),
  exclude_reason TEXT CHECK(exclude_reason IS NULL OR exclude_reason IN ('duplicate', 'empty', 'music')),
  release_tag TEXT,
  ingested_at TEXT NOT NULL,
  UNIQUE(source_group, video_id)
);
CREATE INDEX IF NOT EXISTS idx_corpus_docs_video_key ON documents(video_key);
CREATE INDEX IF NOT EXISTS idx_corpus_docs_cluster_id ON documents(cluster_id);
CREATE INDEX IF NOT EXISTS idx_corpus_docs_kept ON documents(kept);
CREATE INDEX IF NOT EXISTS idx_corpus_docs_group_status ON documents(source_group, source_status);
CREATE INDEX IF NOT EXISTS idx_corpus_docs_usable_kind ON documents(usable, doc_kind);

CREATE TABLE IF NOT EXISTS cluster_edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES ingest_runs(id) ON DELETE CASCADE,
  doc_a_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  doc_b_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('multi_p', 'exact_duplicate', 'near_duplicate', 'contained_clip', 'partial_overlap')),
  jaccard REAL,
  containment REAL,
  shared_kgrams INTEGER
);
CREATE INDEX IF NOT EXISTS idx_corpus_edges_run ON cluster_edges(run_id);
`;

function getTableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function getDocumentColumns(db: DatabaseSync): Set<string> {
  return getTableColumns(db, "documents");
}

function ensureCorpusSchema(db: DatabaseSync, readOnly: boolean): boolean {
  const tables = (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>
  )
    .map((r) => r.name)
    .filter((name) => name !== "runtime_task_lock");

  if (tables.length > 0) {
    const row = tables.includes("corpus_meta")
      ? (db.prepare("SELECT value FROM corpus_meta WHERE key = 'schema_version'").get() as
          | { value: string }
          | undefined)
      : undefined;

    if (
      row?.value !== "1" &&
      row?.value !== "2" &&
      row?.value !== "3" &&
      row?.value !== CORPUS_SCHEMA_VERSION
    ) {
      throw new Error(
        `语料底库 schema 版本不兼容（当前 ${row?.value ?? "未知"}，需要 v${CORPUS_SCHEMA_VERSION}）。`,
      );
    }

    const cols = getDocumentColumns(db);
    const runCols = getTableColumns(db, "ingest_runs");
    const hasLegacyTables = tables.includes("document_cleaning") || tables.includes("clean_runs");
    const needsCols =
      !cols.has("doc_kind") ||
      !cols.has("usable") ||
      !cols.has("exclude_reason") ||
      !cols.has("part_count") ||
      !runCols.has("deleted_docs");

    if (row.value === CORPUS_SCHEMA_VERSION && !needsCols && !hasLegacyTables) {
      return false;
    }
    if (readOnly) {
      return false;
    }

    if (hasLegacyTables) {
      db.exec("DROP TABLE IF EXISTS document_cleaning; DROP TABLE IF EXISTS clean_runs;");
    }
    if (!cols.has("doc_kind")) {
      db.exec(
        "ALTER TABLE documents ADD COLUMN doc_kind TEXT CHECK(doc_kind IS NULL OR doc_kind IN ('lecture', 'notice', 'music', 'invalid'))",
      );
    }
    if (!cols.has("usable")) {
      db.exec("ALTER TABLE documents ADD COLUMN usable INTEGER CHECK(usable IS NULL OR usable IN (0, 1))");
    }
    if (!cols.has("exclude_reason")) {
      db.exec(
        "ALTER TABLE documents ADD COLUMN exclude_reason TEXT CHECK(exclude_reason IS NULL OR exclude_reason IN ('duplicate', 'empty', 'music'))",
      );
    }
    if (!cols.has("part_count")) {
      db.exec("ALTER TABLE documents ADD COLUMN part_count INTEGER NOT NULL DEFAULT 1");
    }
    if (!runCols.has("deleted_docs")) {
      db.exec("ALTER TABLE ingest_runs ADD COLUMN deleted_docs INTEGER NOT NULL DEFAULT 0");
    }
    db.exec("CREATE INDEX IF NOT EXISTS idx_corpus_docs_usable_kind ON documents(usable, doc_kind);");
    const pruned =
      Number(
        db
          .prepare(
            `DELETE FROM documents
             WHERE id NOT IN (SELECT MAX(id) FROM documents GROUP BY source_group, video_id)`,
          )
          .run().changes,
      ) > 0;
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_corpus_docs_group_video ON documents(source_group, video_id);");
    db.prepare("INSERT OR REPLACE INTO corpus_meta (key, value) VALUES ('schema_version', ?)").run(
      CORPUS_SCHEMA_VERSION,
    );
    return hasLegacyTables || pruned;
  }

  if (readOnly) {
    throw new Error("只读模式下语料底库尚未初始化，请先运行 npm run ingest -- weimingzi run。");
  }

  db.exec(CORPUS_SCHEMA_SQL);
  db.prepare("INSERT INTO corpus_meta (key, value) VALUES ('schema_version', ?)").run(
    CORPUS_SCHEMA_VERSION,
  );
  return false;
}

function mapDocRow(row: Record<string, unknown>, normalize = false): CorpusDocumentRecord {
  const rawContent = String(row.content);
  return {
    id: Number(row.id),
    sourceGroup: String(row.source_group),
    videoId: String(row.video_id),
    videoKey: String(row.video_key),
    uploadDate: row.upload_date === null ? null : String(row.upload_date),
    title: String(row.title),
    sourceUrl: row.source_url === null ? null : String(row.source_url),
    durationSec: row.duration_sec === null ? null : Number(row.duration_sec),
    partCount: Math.max(1, Number(row.part_count ?? 1)),
    sourcePath: String(row.source_path),
    sourceStatus: String(row.source_status),
    outputChars: Number(row.output_chars),
    outputBytes: Number(row.output_bytes),
    outputSha256: String(row.output_sha256),
    auditHigh: Number(row.audit_high),
    revisionFailed: Number(row.revision_failed),
    content: normalize ? normalizeCorpusText(rawContent) : rawContent,
    contentSha256: String(row.content_sha256),
    clusterId: String(row.cluster_id),
    clusterKey: String(row.cluster_key),
    kept: Number(row.kept) === 1,
    dedupeReason: row.dedupe_reason === null ? null : (String(row.dedupe_reason) as DedupeReason),
    duplicateOfVideoId:
      row.duplicate_of_video_id === null ? null : String(row.duplicate_of_video_id),
    docKind:
      row.doc_kind === null || row.doc_kind === undefined
        ? null
        : (String(row.doc_kind) as DocKind),
    usable:
      row.usable === null || row.usable === undefined ? null : Number(row.usable) === 1,
    excludeReason:
      row.exclude_reason === null || row.exclude_reason === undefined
        ? null
        : (String(row.exclude_reason) as ExcludeReason),
    releaseTag: row.release_tag === null ? null : String(row.release_tag),
    ingestedAt: String(row.ingested_at),
  };
}

function mapRunRow(row: Record<string, unknown>): CorpusIngestRunRecord {
  return {
    id: Number(row.id),
    sourceRepo: row.source_repo === null ? null : String(row.source_repo),
    sourceTag: row.source_tag === null ? null : String(row.source_tag),
    sourceDir: String(row.source_dir),
    totalDocs: Number(row.total_docs),
    totalClusters: Number(row.total_clusters),
    keptDocs: Number(row.kept_docs),
    dedupedDocs: Number(row.deduped_docs),
    insertedDocs: Number(row.inserted_docs),
    updatedDocs: Number(row.updated_docs),
    unchangedDocs: Number(row.unchanged_docs),
    deletedDocs: Number(row.deleted_docs ?? 0),
    dedupEnabled: Number(row.dedup_enabled) === 1,
    startedAt: String(row.started_at),
    finishedAt: row.finished_at === null ? null : String(row.finished_at),
    status: String(row.status) as CorpusIngestRunRecord["status"],
  };
}

export interface SaveCorpusBatchInput {
  readonly sourceRepo?: string | null;
  readonly sourceTag?: string | null;
  readonly sourceDir: string;
  readonly dedupEnabled: boolean;
  readonly totalClusters: number;
  readonly docs: readonly ClusteredDoc[];
  readonly edges: readonly ClusterEdge[];
  /** When true (unfiltered full base release sync), deletes rows absent from this batch. */
  readonly pruneMissing?: boolean;
}

export interface SaveCorpusBatchResult {
  readonly runId: number;
  readonly insertedDocs: number;
  readonly updatedDocs: number;
  readonly unchangedDocs: number;
  readonly deletedDocs: number;
  readonly savedEdges: number;
}

export interface SaveCleaningResult {
  readonly updatedDocs: number;
  readonly unchangedDocs: number;
  readonly vacuumed: boolean;
}

/**
 * Standalone, pipeline-neutral SQLite corpus store (`data/weimingzi-corpus.sqlite`).
 * Holds raw verbatim transcripts, provenance metadata, cluster/dedup annotations, and
 * lightweight rule-based cleaning columns (`doc_kind`, `usable`, `exclude_reason`) without
 * ever deleting rows or duplicating transcript bodies.
 */
export class WeimingziCorpusStore {
  private readonly db: DatabaseSync;
  private readonly task?: TaskSession;
  private readonly reclaimedLegacyTables: boolean;
  readonly path: string;

  constructor(dbPath: string, options: { readOnly?: boolean; busyTimeoutMs?: number } = {}) {
    this.path = dbPath;
    if (!options.readOnly && dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = options.readOnly
      ? new DatabaseSync(dbPath, { readOnly: true })
      : new DatabaseSync(dbPath);
    try {
      this.db.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${options.busyTimeoutMs ?? 5000};`);
      if (!options.readOnly) {
        this.task = new TaskSession(this.db, "ingest");
        this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
        this.reclaimedLegacyTables = this.task.mutate(() => ensureCorpusSchema(this.db, false));
        if (this.reclaimedLegacyTables) {
          this.db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;");
        }
      } else {
        this.reclaimedLegacyTables = ensureCorpusSchema(this.db, true);
      }
    } catch (error) {
      try {
        this.task?.release();
      } finally {
        this.db.close();
      }
      throw error;
    }
  }

  close(): void {
    try {
      this.task?.release();
    } finally {
      this.db.close();
    }
  }

  checkIntegrity(): { ok: boolean; foreignKeyViolations: unknown[]; integrityCheck: string[] } {
    const foreignKeyViolations = this.db.prepare("PRAGMA foreign_key_check").all();
    const integrityRows = this.db.prepare("PRAGMA integrity_check").all() as Array<{
      integrity_check: string;
    }>;
    const integrityCheck = integrityRows.map((r) => String(r.integrity_check));
    return {
      foreignKeyViolations,
      integrityCheck,
      ok:
        foreignKeyViolations.length === 0 &&
        integrityCheck.length === 1 &&
        integrityCheck[0] === "ok",
    };
  }

  saveIngestBatch(input: SaveCorpusBatchInput): SaveCorpusBatchResult {
    if (!this.task) throw new Error("只读语料底库不允许写入");

    const result = this.task.mutate(() => {
      const startedAt = nowIso();
      const keptCount = input.docs.filter((d) => d.kept).length;
      const dedupedCount = input.docs.length - keptCount;

      const runInsert = this.db
        .prepare(
          `INSERT INTO ingest_runs (
             source_repo, source_tag, source_dir,
             total_docs, total_clusters, kept_docs, deduped_docs,
             dedup_enabled, started_at, status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')`,
        )
        .run(
          input.sourceRepo ?? null,
          input.sourceTag ?? null,
          input.sourceDir,
          input.docs.length,
          input.totalClusters,
          keptCount,
          dedupedCount,
          input.dedupEnabled ? 1 : 0,
          startedAt,
        );
      const runId = Number(runInsert.lastInsertRowid);

      const selectExisting = this.db.prepare(
        `SELECT id, video_key, upload_date, title, source_url, duration_sec, part_count,
                source_path, source_status, output_chars, output_bytes, output_sha256,
                audit_high, revision_failed, content_sha256,
                cluster_id, cluster_key, kept, dedupe_reason, duplicate_of_video_id,
                release_tag, ingested_at
         FROM documents
         WHERE source_group = ? AND video_id = ?`,
      );
      const insertDoc = this.db.prepare(
        `INSERT INTO documents (
           source_group, video_id, video_key, upload_date, title, source_url, duration_sec, part_count,
           source_path, source_status, output_chars, output_bytes, output_sha256,
           audit_high, revision_failed, content, content_sha256,
           cluster_id, cluster_key, kept, dedupe_reason, duplicate_of_video_id,
           release_tag, ingested_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const updateDocPreserveClean = this.db.prepare(
        `UPDATE documents
         SET video_key = ?, upload_date = ?, title = ?, source_url = ?, duration_sec = ?, part_count = ?,
             source_path = ?, source_status = ?, output_chars = ?, output_bytes = ?, output_sha256 = ?,
             audit_high = ?, revision_failed = ?, content = ?, content_sha256 = ?,
             cluster_id = ?, cluster_key = ?, kept = ?, dedupe_reason = ?, duplicate_of_video_id = ?,
             release_tag = ?, ingested_at = ?
         WHERE id = ?`,
      );
      const updateDocResetClean = this.db.prepare(
        `UPDATE documents
         SET video_key = ?, upload_date = ?, title = ?, source_url = ?, duration_sec = ?, part_count = ?,
             source_path = ?, source_status = ?, output_chars = ?, output_bytes = ?, output_sha256 = ?,
             audit_high = ?, revision_failed = ?, content = ?, content_sha256 = ?,
             cluster_id = ?, cluster_key = ?, kept = ?, dedupe_reason = ?, duplicate_of_video_id = ?,
             doc_kind = NULL, usable = NULL, exclude_reason = NULL,
             release_tag = ?, ingested_at = ?
         WHERE id = ?`,
      );

      let insertedDocs = 0;
      let updatedDocs = 0;
      let unchangedDocs = 0;
      const docIdsByIndex: number[] = new Array(input.docs.length);

      for (let i = 0; i < input.docs.length; i++) {
        const item = input.docs[i]!;
        const d = item.doc;
        const partCount = Math.max(1, Number(d.partCount ?? 1));
        const keptInt = item.kept ? 1 : 0;
        const releaseTag = input.sourceTag ?? null;

        const existing = selectExisting.get(d.sourceGroup, d.videoId) as
          | {
              id: number;
              video_key: string;
              upload_date: string | null;
              title: string;
              source_url: string | null;
              duration_sec: number | null;
              part_count: number;
              source_path: string;
              source_status: string;
              output_chars: number;
              output_bytes: number;
              output_sha256: string;
              audit_high: number;
              revision_failed: number;
              content_sha256: string;
              cluster_id: string;
              cluster_key: string;
              kept: number;
              dedupe_reason: string | null;
              duplicate_of_video_id: string | null;
              release_tag: string | null;
              ingested_at: string;
            }
          | undefined;

        if (!existing) {
          const res = insertDoc.run(
            d.sourceGroup,
            d.videoId,
            d.videoKey,
            d.uploadDate,
            d.title,
            d.sourceUrl,
            d.durationSec,
            partCount,
            d.polishedMdPath,
            d.status,
            d.outputChars,
            d.outputBytes,
            d.outputSha256,
            d.auditHigh,
            d.revisionFailed,
            d.content,
            d.contentSha256,
            item.clusterId,
            item.clusterKey,
            keptInt,
            item.dedupeReason,
            item.duplicateOfVideoId,
            releaseTag,
            startedAt,
          );
          docIdsByIndex[i] = Number(res.lastInsertRowid);
          insertedDocs++;
        } else {
          docIdsByIndex[i] = Number(existing.id);
          const existingDuration = existing.duration_sec === null ? null : Number(existing.duration_sec);
          const existingPartCount = Math.max(1, Number(existing.part_count ?? 1));
          const existingUploadDate = existing.upload_date === null ? null : String(existing.upload_date);
          const existingSourceUrl = existing.source_url === null ? null : String(existing.source_url);
          const existingDedupeReason = existing.dedupe_reason === null ? null : String(existing.dedupe_reason);
          const existingDupOf =
            existing.duplicate_of_video_id === null ? null : String(existing.duplicate_of_video_id);
          const existingReleaseTag = existing.release_tag === null ? null : String(existing.release_tag);

          const classificationInputsChanged =
            String(existing.content_sha256) !== d.contentSha256 ||
            String(existing.title) !== d.title ||
            existingDuration !== d.durationSec ||
            Number(existing.kept) !== keptInt;

          const sourceChanged =
            classificationInputsChanged ||
            existingPartCount !== partCount ||
            String(existing.video_key) !== d.videoKey ||
            existingUploadDate !== d.uploadDate ||
            existingSourceUrl !== d.sourceUrl ||
            String(existing.source_path) !== d.polishedMdPath ||
            String(existing.source_status) !== d.status ||
            Number(existing.output_chars) !== d.outputChars ||
            Number(existing.output_bytes) !== d.outputBytes ||
            String(existing.output_sha256) !== d.outputSha256 ||
            Number(existing.audit_high) !== d.auditHigh ||
            Number(existing.revision_failed) !== d.revisionFailed;

          const annotationChanged =
            String(existing.cluster_id) !== item.clusterId ||
            String(existing.cluster_key) !== item.clusterKey ||
            existingDedupeReason !== item.dedupeReason ||
            existingDupOf !== item.duplicateOfVideoId ||
            (releaseTag !== null && existingReleaseTag !== releaseTag);

          if (sourceChanged || annotationChanged) {
            const stmt = classificationInputsChanged ? updateDocResetClean : updateDocPreserveClean;
            stmt.run(
              d.videoKey,
              d.uploadDate,
              d.title,
              d.sourceUrl,
              d.durationSec,
              partCount,
              d.polishedMdPath,
              d.status,
              d.outputChars,
              d.outputBytes,
              d.outputSha256,
              d.auditHigh,
              d.revisionFailed,
              d.content,
              d.contentSha256,
              item.clusterId,
              item.clusterKey,
              keptInt,
              item.dedupeReason,
              item.duplicateOfVideoId,
              releaseTag ?? existingReleaseTag,
              sourceChanged ? startedAt : String(existing.ingested_at),
              existing.id,
            );
            updatedDocs++;
          } else {
            unchangedDocs++;
          }
        }
      }

      this.db.prepare("DELETE FROM cluster_edges").run();

      let deletedDocs = 0;
      if (input.pruneMissing) {
        const activeIds = new Set<number>(docIdsByIndex);
        const existingIds = (
          this.db.prepare("SELECT id FROM documents").all() as Array<{ id: number }>
        ).map((r) => Number(r.id));
        const deleteDoc = this.db.prepare("DELETE FROM documents WHERE id = ?");
        for (const id of existingIds) {
          if (!activeIds.has(id)) {
            deleteDoc.run(id);
            deletedDocs++;
          }
        }
      }

      const insertEdge = this.db.prepare(
        `INSERT INTO cluster_edges (run_id, doc_a_id, doc_b_id, kind, jaccard, containment, shared_kgrams)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      let savedEdges = 0;
      for (const edge of input.edges) {
        const docAId = docIdsByIndex[edge.docA];
        const docBId = docIdsByIndex[edge.docB];
        if (docAId === undefined || docBId === undefined) continue;
        insertEdge.run(
          runId,
          docAId,
          docBId,
          edge.kind,
          edge.jaccard ?? null,
          edge.containment ?? null,
          edge.sharedKgrams ?? null,
        );
        savedEdges++;
      }

      const finishedAt = nowIso();
      this.db
        .prepare(
          `UPDATE ingest_runs
           SET inserted_docs = ?, updated_docs = ?, unchanged_docs = ?, deleted_docs = ?, finished_at = ?, status = 'completed'
           WHERE id = ?`,
        )
        .run(insertedDocs, updatedDocs, unchangedDocs, deletedDocs, finishedAt, runId);

      if (input.sourceTag) {
        this.db
          .prepare("INSERT OR REPLACE INTO corpus_meta (key, value) VALUES ('latest_release_tag', ?)")
          .run(input.sourceTag);
      }
      if (input.sourceRepo) {
        this.db
          .prepare("INSERT OR REPLACE INTO corpus_meta (key, value) VALUES ('latest_release_repo', ?)")
          .run(input.sourceRepo);
      }

      return { runId, insertedDocs, updatedDocs, unchangedDocs, deletedDocs, savedEdges };
    });

    if (result.deletedDocs > 0) {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;");
    }

    return result;
  }

  saveCleaningResults(results: readonly CleanClassification[]): SaveCleaningResult {
    if (!this.task) throw new Error("只读语料底库不允许写入");

    const counts = this.task.mutate(() => {
      const selectExisting = this.db.prepare(
        "SELECT doc_kind, usable, exclude_reason FROM documents WHERE id = ?",
      );
      const updateRow = this.db.prepare(
        "UPDATE documents SET doc_kind = ?, usable = ?, exclude_reason = ? WHERE id = ?",
      );

      let updatedDocs = 0;
      let unchangedDocs = 0;

      for (const r of results) {
        const usableInt = r.usable ? 1 : 0;
        const existing = selectExisting.get(r.docId) as
          | { doc_kind: string | null; usable: number | null; exclude_reason: string | null }
          | undefined;
        if (!existing) continue;

        if (
          existing.doc_kind === r.docKind &&
          existing.usable === usableInt &&
          existing.exclude_reason === r.excludeReason
        ) {
          unchangedDocs++;
        } else {
          updateRow.run(r.docKind, usableInt, r.excludeReason, r.docId);
          updatedDocs++;
        }
      }

      this.db
        .prepare("INSERT OR REPLACE INTO corpus_meta (key, value) VALUES ('last_cleaned_at', ?)")
        .run(nowIso());

      return { updatedDocs, unchangedDocs };
    });

    return { ...counts, vacuumed: this.reclaimedLegacyTables };
  }

  listDocuments(
    filter: {
      keptOnly?: boolean;
      usableOnly?: boolean;
      docKinds?: readonly DocKind[];
      normalize?: boolean;
      limit?: number;
    } = {},
  ): CorpusDocumentRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.keptOnly) {
      clauses.push("kept = 1");
    }
    if (filter.usableOnly) {
      clauses.push("usable = 1");
    }
    if (filter.docKinds && filter.docKinds.length > 0) {
      clauses.push(`doc_kind IN (${filter.docKinds.map(() => "?").join(", ")})`);
      params.push(...filter.docKinds);
    }
    let sql = "SELECT * FROM documents";
    if (clauses.length > 0) sql += ` WHERE ${clauses.join(" AND ")}`;
    sql += " ORDER BY id ASC";
    if (filter.limit !== undefined) {
      sql += " LIMIT ?";
      params.push(filter.limit);
    }
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => mapDocRow(row, Boolean(filter.normalize)));
  }

  private getCleaningSummary(totalDocuments: number): CorpusCleaningSummary | null {
    const cols = getDocumentColumns(this.db);
    if (!cols.has("doc_kind") || !cols.has("usable")) return null;

    const counts = this.db
      .prepare(
        `SELECT
           COUNT(usable) AS cleaned,
           COALESCE(SUM(CASE WHEN usable = 1 THEN 1 ELSE 0 END), 0) AS usable_docs,
           COALESCE(SUM(CASE WHEN usable = 0 THEN 1 ELSE 0 END), 0) AS excluded_docs
         FROM documents`,
      )
      .get() as { cleaned: number; usable_docs: number; excluded_docs: number };

    const cleanedDocs = Number(counts.cleaned);
    if (cleanedDocs === 0) return null;

    const byDocKind: Record<DocKind, number> = { lecture: 0, notice: 0, music: 0, invalid: 0 };
    const kindRows = this.db
      .prepare("SELECT doc_kind, COUNT(*) AS c FROM documents WHERE doc_kind IS NOT NULL GROUP BY doc_kind")
      .all() as Array<{ doc_kind: DocKind; c: number }>;
    for (const r of kindRows) {
      byDocKind[r.doc_kind] = Number(r.c);
    }

    const byExcludeReason: Record<ExcludeReason, number> = { duplicate: 0, empty: 0, music: 0 };
    const reasonRows = this.db
      .prepare(
        "SELECT exclude_reason, COUNT(*) AS c FROM documents WHERE exclude_reason IS NOT NULL GROUP BY exclude_reason",
      )
      .all() as Array<{ exclude_reason: ExcludeReason; c: number }>;
    for (const r of reasonRows) {
      byExcludeReason[r.exclude_reason] = Number(r.c);
    }

    const cleanedAtRow = this.db
      .prepare("SELECT value FROM corpus_meta WHERE key = 'last_cleaned_at'")
      .get() as { value: string } | undefined;

    return {
      cleanedDocs,
      uncleanedDocs: Math.max(0, totalDocuments - cleanedDocs),
      usableDocs: Number(counts.usable_docs),
      excludedDocs: Number(counts.excluded_docs),
      byDocKind,
      byExcludeReason,
      lastCleanedAt: cleanedAtRow?.value ?? null,
    };
  }

  getStatus(): CorpusStatusSummary {
    const schemaRow = this.db
      .prepare("SELECT value FROM corpus_meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;

    const counts = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN kept = 1 THEN 1 ELSE 0 END), 0) AS kept,
           COUNT(DISTINCT cluster_id) AS clusters
         FROM documents`,
      )
      .get() as { total: number; kept: number; clusters: number };

    const edgeCountRow = this.db.prepare("SELECT COUNT(*) AS c FROM cluster_edges").get() as {
      c: number;
    };

    const byGroup: Record<string, { total: number; kept: number; deduped: number }> = {};
    const groupRows = this.db
      .prepare(
        `SELECT source_group, COUNT(*) AS total, COALESCE(SUM(CASE WHEN kept = 1 THEN 1 ELSE 0 END), 0) AS kept
         FROM documents
         GROUP BY source_group
         ORDER BY source_group`,
      )
      .all() as Array<{ source_group: string; total: number; kept: number }>;
    for (const r of groupRows) {
      byGroup[r.source_group] = {
        total: Number(r.total),
        kept: Number(r.kept),
        deduped: Number(r.total) - Number(r.kept),
      };
    }

    const byStatus: Record<string, { total: number; kept: number; deduped: number }> = {};
    const statusRows = this.db
      .prepare(
        `SELECT source_status, COUNT(*) AS total, COALESCE(SUM(CASE WHEN kept = 1 THEN 1 ELSE 0 END), 0) AS kept
         FROM documents
         GROUP BY source_status
         ORDER BY source_status`,
      )
      .all() as Array<{ source_status: string; total: number; kept: number }>;
    for (const r of statusRows) {
      byStatus[r.source_status] = {
        total: Number(r.total),
        kept: Number(r.kept),
        deduped: Number(r.total) - Number(r.kept),
      };
    }

    const latestRunRow = this.db
      .prepare("SELECT * FROM ingest_runs ORDER BY id DESC LIMIT 1")
      .get() as Record<string, unknown> | undefined;

    const totalDocuments = Number(counts.total);
    const keptDocuments = Number(counts.kept);

    return {
      dbPath: this.path,
      schemaVersion: schemaRow?.value ?? CORPUS_SCHEMA_VERSION,
      totalDocuments,
      keptDocuments,
      dedupedDocuments: totalDocuments - keptDocuments,
      totalClusters: Number(counts.clusters),
      totalEdges: Number(edgeCountRow.c),
      byGroup,
      byStatus,
      latestRun: latestRunRow ? mapRunRow(latestRunRow) : null,
      cleaning: this.getCleaningSummary(totalDocuments),
    };
  }
}
