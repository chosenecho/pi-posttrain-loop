import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TaskSession, ensureRunOwnerColumn } from "../../shared/task-store.js";
import { nowIso, sha256Hex } from "../../shared/utils.js";
import {
  CPT_SCHEMA_SQL,
  CPT_SCHEMA_VERSION,
  type CptArtifactStatus,
  type CptCallRole,
  type CptCallStatus,
  type CptExportKind,
  type CptExportRunRecord,
  type CptIntegrityReport,
  type CptJudgeVerdict,
  type CptMaterialRecord,
  type CptMaterialTierRecord,
  type CptRewriteRecord,
  type CptRewriteView,
  type CptRunKind,
  type CptRunRecord,
  type CptRunStatus,
  type CptStatusSummary,
  type CptSynthesisRecord,
  type CptTier,
} from "./schema-sql.js";

export {
  CPT_SCHEMA_SQL,
  CPT_SCHEMA_VERSION,
  type CptArtifactStatus,
  type CptCallRole,
  type CptCallStatus,
  type CptExportKind,
  type CptExportRunRecord,
  type CptIntegrityReport,
  type CptJudgeVerdict,
  type CptMaterialRecord,
  type CptMaterialTierRecord,
  type CptRewriteRecord,
  type CptRewriteView,
  type CptRunKind,
  type CptRunRecord,
  type CptRunStatus,
  type CptStatusSummary,
  type CptSynthesisRecord,
  type CptTier,
};

export interface InsertCptMaterialInput {
  videoId: string;
  videoKey: string;
  clusterId: string;
  sourceGroup: string;
  title: string;
  uploadDate?: string | null;
  partCount?: number;
  content: string;
  sourcePath?: string | null;
}

export interface CreateCptRunInput {
  kind: CptRunKind;
  config?: Record<string, unknown>;
  prompts?: Record<string, unknown>;
  skills?: unknown[];
  status?: CptRunStatus;
  startedAt?: string;
}

export interface UpsertMaterialTierInput {
  materialId: number;
  runId: number;
  tier: CptTier;
  series?: string | null;
  topics?: readonly string[];
  reason: string;
  ruleFlags?: Record<string, unknown>;
}

export interface CreateRewriteInput {
  materialId: number;
  runId: number;
  view: CptRewriteView;
  attemptNo?: number;
  status?: CptArtifactStatus;
  content: string;
  ruleChecks?: Record<string, unknown>;
  judgeVerdict?: CptJudgeVerdict | null;
  judgeIssues?: readonly string[] | null;
  judgeFeedback?: string | null;
}

export interface RecordRewriteJudgeInput {
  rewriteId: number;
  verdict: CptJudgeVerdict;
  issues: readonly string[];
  feedback?: string | null;
}

export interface CreateSynthesisInput {
  runId: number;
  topicKey: string;
  topicTitle: string;
  sourceMaterialIds: readonly number[];
  attemptNo?: number;
  status?: CptArtifactStatus;
  content: string;
  ruleChecks?: Record<string, unknown>;
  judgeVerdict?: CptJudgeVerdict | null;
  judgeIssues?: readonly string[] | null;
  judgeFeedback?: string | null;
}

export interface RecordSynthesisJudgeInput {
  synthesisId: number;
  verdict: CptJudgeVerdict;
  issues: readonly string[];
  feedback?: string | null;
}

export interface StartCptModelCallInput {
  runId: number;
  role: CptCallRole;
  materialId?: number | null;
  rewriteId?: number | null;
  synthesisId?: number | null;
  inputRefs?: Record<string, unknown>;
}

export interface RecordCptExportRunInput {
  runId?: number | null;
  exportKind: CptExportKind;
  outputPath: string;
  manifestPath?: string | null;
  outputSha256: string;
  recordCount: number;
  totalChars: number;
  estTokens: number;
  filterPolicy?: Record<string, unknown>;
  stats?: Record<string, unknown>;
}

export interface CptMaterialWithTier {
  material: CptMaterialRecord;
  tier: CptTier;
  series: string | null;
  topics: string[];
  reason: string;
}

export interface CptPassedRewriteWithMaterial {
  rewrite: CptRewriteRecord;
  material: CptMaterialRecord;
  tier: CptTier | null;
  series: string | null;
  topics: string[];
}

export interface CptPassedSynthesisWithSources {
  synthesis: CptSynthesisRecord;
  sourceMaterialIds: number[];
  sourceClusterIds: string[];
}

export interface CptRewriteReviewRow {
  rewrite: CptRewriteRecord;
  material: CptMaterialRecord;
  tier: CptTier | null;
  series: string | null;
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Isolated SQLite store for Continued Pretraining (`data/weimingzi-cpt.sqlite`).
 * Consumes pre-ingested `materials` and tracks tiering, multi-view rewrites,
 * cross-document syntheses, LLM call audits, and export manifests.
 */
export class CptStore {
  readonly databasePath: string;
  private readonly db: DatabaseSync;
  private readonly task?: TaskSession;

  constructor(databasePath: string, options: { readOnly?: boolean; busyTimeoutMs?: number } = {}) {
    this.databasePath = databasePath;
    if (!options.readOnly && databasePath !== ":memory:") {
      mkdirSync(dirname(databasePath), { recursive: true });
    }
    this.db = new DatabaseSync(databasePath, { readOnly: options.readOnly ?? false });
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? 5000};`);
    try {
      if (!options.readOnly) {
        this.task = new TaskSession(this.db, "cpt");
        if (databasePath !== ":memory:") {
          this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
        }
        this.task.mutate(() => {
          this.db.exec(CPT_SCHEMA_SQL);
          ensureRunOwnerColumn(this.db, "cpt_runs");
          this.db
            .prepare("INSERT OR REPLACE INTO cpt_meta (key, value) VALUES ('schema_version', ?)")
            .run(CPT_SCHEMA_VERSION);
        });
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

  get signal(): AbortSignal | undefined {
    return this.task?.signal;
  }

  abort(reason?: unknown): void {
    this.task?.abort(reason);
  }

  close(): void {
    try {
      this.task?.release();
    } finally {
      this.db.close();
    }
  }

  transaction<T>(fn: () => T): T {
    if (!this.task) throw new Error("只读 CptStore 不执行写事务");
    return this.task.mutate(fn);
  }

  private hasTable(name: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(name),
    );
  }

  getSchemaVersion(): string | null {
    if (!this.hasTable("cpt_meta")) return null;
    const row = this.db
      .prepare("SELECT value FROM cpt_meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  checkIntegrity(): CptIntegrityReport {
    const foreignKeyViolations = this.db.prepare("PRAGMA foreign_key_check").all();
    const rows = this.db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
    const integrityCheck = rows.map((row) => row.integrity_check);
    const ok =
      foreignKeyViolations.length === 0 &&
      integrityCheck.length === 1 &&
      integrityCheck[0] === "ok";
    return { foreignKeyViolations, integrityCheck, ok };
  }

  insertMaterials(items: readonly InsertCptMaterialInput[]): { inserted: number; skipped: number } {
    return this.transaction(() => {
      const stmt = this.db.prepare(`
        INSERT OR IGNORE INTO materials (
          video_id, video_key, cluster_id, source_group, title, upload_date,
          part_count, content, sha256, char_count, source_path, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const createdAt = nowIso();
      let inserted = 0;
      let skipped = 0;
      for (const item of items) {
        const res = stmt.run(
          item.videoId,
          item.videoKey,
          item.clusterId,
          item.sourceGroup,
          item.title,
          item.uploadDate ?? null,
          item.partCount ?? 1,
          item.content,
          sha256Hex(item.content),
          item.content.length,
          item.sourcePath ?? null,
          createdAt,
        );
        if (Number(res.changes) > 0) inserted++;
        else skipped++;
      }
      return { inserted, skipped };
    });
  }

  getMaterialById(id: number): CptMaterialRecord | null {
    const row = this.db
      .prepare("SELECT * FROM materials WHERE id = ?")
      .get(id) as CptMaterialRecord | undefined;
    return row ?? null;
  }

  listMaterials(options: {
    limit?: number;
    offset?: number;
    untieredOnly?: boolean;
    tiers?: readonly CptTier[];
  } = {}): CptMaterialRecord[] {
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (options.untieredOnly) {
      where.push("t.material_id IS NULL");
    }
    if (options.tiers && options.tiers.length > 0) {
      where.push(`t.tier IN (${options.tiers.map(() => "?").join(", ")})`);
      params.push(...options.tiers);
    }

    const joinSql =
      options.untieredOnly || (options.tiers && options.tiers.length > 0)
        ? "LEFT JOIN material_tiers t ON t.material_id = m.id"
        : "";
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    let limitSql = "";
    if (options.limit !== undefined) {
      limitSql = " LIMIT ?";
      params.push(options.limit);
      if (options.offset !== undefined) {
        limitSql += " OFFSET ?";
        params.push(options.offset);
      }
    }

    return this.db
      .prepare(`SELECT m.* FROM materials m ${joinSql} ${whereSql} ORDER BY m.id ASC${limitSql}`)
      .all(...params) as unknown as CptMaterialRecord[];
  }

  createRun(input: CreateCptRunInput): number {
    return this.transaction(() => {
      const res = this.db
        .prepare(`
          INSERT INTO cpt_runs (
            kind, status, config_json, prompts_json, skills_json, owner_token, started_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.kind,
          input.status ?? "running",
          JSON.stringify(input.config ?? {}),
          JSON.stringify(input.prompts ?? {}),
          JSON.stringify(input.skills ?? []),
          this.task?.ownerToken ?? null,
          input.startedAt ?? nowIso(),
        );
      return Number(res.lastInsertRowid);
    });
  }

  finishRun(
    runId: number,
    status: Exclude<CptRunStatus, "running">,
    error: string | null = null,
  ): void {
    this.transaction(() => {
      this.db
        .prepare("UPDATE cpt_runs SET status = ?, finished_at = ?, error = ? WHERE id = ?")
        .run(status, nowIso(), error, runId);
    });
  }

  recoverInterruptedRuns(): { runs: number; calls: number } {
    return this.transaction(() => {
      const now = nowIso();
      const runs = Number(
        this.db
          .prepare(
            "UPDATE cpt_runs SET status = 'interrupted', finished_at = COALESCE(finished_at, ?), error = COALESCE(error, 'process_interrupted') WHERE status = 'running'",
          )
          .run(now).changes,
      );
      const calls = Number(
        this.db
          .prepare(
            "UPDATE model_calls SET status = 'interrupted', finished_at = COALESCE(finished_at, ?), error = COALESCE(error, 'process_interrupted') WHERE status = 'running'",
          )
          .run(now).changes,
      );
      return { runs, calls };
    });
  }

  listTieredMaterials(options: {
    tiers?: readonly CptTier[];
    limit?: number;
  } = {}): CptMaterialWithTier[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (options.tiers && options.tiers.length > 0) {
      where.push(`t.tier IN (${options.tiers.map(() => "?").join(", ")})`);
      params.push(...options.tiers);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const limitSql = options.limit !== undefined ? " LIMIT ?" : "";
    if (options.limit !== undefined) params.push(options.limit);

    const rows = this.db
      .prepare(`
        SELECT
          m.id, m.video_id, m.video_key, m.cluster_id, m.source_group, m.title,
          m.upload_date, m.part_count, m.content, m.sha256, m.char_count, m.source_path, m.created_at,
          t.tier AS tier_value, t.series AS tier_series, t.topics_json AS tier_topics_json, t.reason AS tier_reason
        FROM materials m
        INNER JOIN material_tiers t ON t.material_id = m.id
        ${whereSql}
        ORDER BY m.id ASC${limitSql}
      `)
      .all(...params) as unknown as Array<
      CptMaterialRecord & {
        tier_value: CptTier;
        tier_series: string | null;
        tier_topics_json: string;
        tier_reason: string;
      }
    >;

    return rows.map((row) => ({
      material: {
        id: Number(row.id),
        video_id: row.video_id,
        video_key: row.video_key,
        cluster_id: row.cluster_id,
        source_group: row.source_group,
        title: row.title,
        upload_date: row.upload_date,
        part_count: Number(row.part_count),
        content: row.content,
        sha256: row.sha256,
        char_count: Number(row.char_count),
        source_path: row.source_path,
        created_at: row.created_at,
      },
      tier: row.tier_value,
      series: row.tier_series,
      topics: parseJsonStringArray(row.tier_topics_json),
      reason: row.tier_reason,
    }));
  }

  listMaterialsPendingRewrite(options: {
    view: CptRewriteView;
    tiers?: readonly CptTier[];
    limit?: number;
  }): CptMaterialWithTier[] {
    const where: string[] = [
      "NOT EXISTS (SELECT 1 FROM rewrites r WHERE r.material_id = m.id AND r.view = ? AND r.status = 'pass')",
    ];
    const params: Array<string | number> = [options.view];
    if (options.tiers && options.tiers.length > 0) {
      where.push(`t.tier IN (${options.tiers.map(() => "?").join(", ")})`);
      params.push(...options.tiers);
    }
    const limitSql = options.limit !== undefined ? " LIMIT ?" : "";
    if (options.limit !== undefined) params.push(options.limit);

    const rows = this.db
      .prepare(`
        SELECT
          m.id, m.video_id, m.video_key, m.cluster_id, m.source_group, m.title,
          m.upload_date, m.part_count, m.content, m.sha256, m.char_count, m.source_path, m.created_at,
          t.tier AS tier_value, t.series AS tier_series, t.topics_json AS tier_topics_json, t.reason AS tier_reason
        FROM materials m
        INNER JOIN material_tiers t ON t.material_id = m.id
        WHERE ${where.join(" AND ")}
        ORDER BY m.id ASC${limitSql}
      `)
      .all(...params) as unknown as Array<
      CptMaterialRecord & {
        tier_value: CptTier;
        tier_series: string | null;
        tier_topics_json: string;
        tier_reason: string;
      }
    >;

    return rows.map((row) => ({
      material: {
        id: Number(row.id),
        video_id: row.video_id,
        video_key: row.video_key,
        cluster_id: row.cluster_id,
        source_group: row.source_group,
        title: row.title,
        upload_date: row.upload_date,
        part_count: Number(row.part_count),
        content: row.content,
        sha256: row.sha256,
        char_count: Number(row.char_count),
        source_path: row.source_path,
        created_at: row.created_at,
      },
      tier: row.tier_value,
      series: row.tier_series,
      topics: parseJsonStringArray(row.tier_topics_json),
      reason: row.tier_reason,
    }));
  }

  getNextRewriteAttemptNo(materialId: number, view: CptRewriteView): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(attempt_no), 0) AS max_attempt FROM rewrites WHERE material_id = ? AND view = ?")
      .get(materialId, view) as { max_attempt: number };
    return Number(row.max_attempt) + 1;
  }

  getNextSynthesisAttemptNo(topicKey: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(attempt_no), 0) AS max_attempt FROM syntheses WHERE topic_key = ?")
      .get(topicKey) as { max_attempt: number };
    return Number(row.max_attempt) + 1;
  }

  listPassedSynthesisTopicKeys(): Set<string> {
    if (!this.hasTable("syntheses")) return new Set();
    const rows = this.db
      .prepare("SELECT DISTINCT topic_key FROM syntheses WHERE status = 'pass'")
      .all() as Array<{ topic_key: string }>;
    return new Set(rows.map((r) => r.topic_key));
  }

  listPassedRewrites(options: {
    views?: readonly CptRewriteView[];
    tiers?: readonly CptTier[];
  } = {}): CptPassedRewriteWithMaterial[] {
    if (!this.hasTable("rewrites")) return [];
    const where: string[] = ["r.status = 'pass'"];
    const params: Array<string | number> = [];
    if (options.views && options.views.length > 0) {
      where.push(`r.view IN (${options.views.map(() => "?").join(", ")})`);
      params.push(...options.views);
    }
    if (options.tiers && options.tiers.length > 0) {
      where.push(`t.tier IN (${options.tiers.map(() => "?").join(", ")})`);
      params.push(...options.tiers);
    }

    const rows = this.db
      .prepare(`
        SELECT
          r.id AS r_id, r.material_id AS r_material_id, r.run_id AS r_run_id, r.view AS r_view,
          r.attempt_no AS r_attempt_no, r.status AS r_status, r.content AS r_content,
          r.sha256 AS r_sha256, r.char_count AS r_char_count, r.rule_checks_json AS r_rule_checks_json,
          r.judge_verdict AS r_judge_verdict, r.judge_issues_json AS r_judge_issues_json,
          r.judge_feedback AS r_judge_feedback, r.created_at AS r_created_at, r.updated_at AS r_updated_at,
          m.id AS m_id, m.video_id AS m_video_id, m.video_key AS m_video_key, m.cluster_id AS m_cluster_id,
          m.source_group AS m_source_group, m.title AS m_title, m.upload_date AS m_upload_date,
          m.part_count AS m_part_count, m.content AS m_content, m.sha256 AS m_sha256,
          m.char_count AS m_char_count, m.source_path AS m_source_path, m.created_at AS m_created_at,
          t.tier AS t_tier, t.series AS t_series, t.topics_json AS t_topics_json
        FROM rewrites r
        INNER JOIN materials m ON m.id = r.material_id
        LEFT JOIN material_tiers t ON t.material_id = m.id
        WHERE ${where.join(" AND ")}
        ORDER BY r.material_id ASC, r.view ASC, r.attempt_no DESC, r.id DESC
      `)
      .all(...params) as Array<Record<string, unknown>>;

    const seen = new Set<string>();
    const out: CptPassedRewriteWithMaterial[] = [];
    for (const row of rows) {
      const key = `${String(row.r_material_id)}:${String(row.r_view)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        rewrite: {
          id: Number(row.r_id),
          material_id: Number(row.r_material_id),
          run_id: Number(row.r_run_id),
          view: row.r_view as CptRewriteView,
          attempt_no: Number(row.r_attempt_no),
          status: row.r_status as CptArtifactStatus,
          content: String(row.r_content),
          sha256: String(row.r_sha256),
          char_count: Number(row.r_char_count),
          rule_checks_json: String(row.r_rule_checks_json),
          judge_verdict: (row.r_judge_verdict as CptJudgeVerdict | null) ?? null,
          judge_issues_json: (row.r_judge_issues_json as string | null) ?? null,
          judge_feedback: (row.r_judge_feedback as string | null) ?? null,
          created_at: String(row.r_created_at),
          updated_at: String(row.r_updated_at),
        },
        material: {
          id: Number(row.m_id),
          video_id: String(row.m_video_id),
          video_key: String(row.m_video_key),
          cluster_id: String(row.m_cluster_id),
          source_group: String(row.m_source_group),
          title: String(row.m_title),
          upload_date: (row.m_upload_date as string | null) ?? null,
          part_count: Number(row.m_part_count),
          content: String(row.m_content),
          sha256: String(row.m_sha256),
          char_count: Number(row.m_char_count),
          source_path: (row.m_source_path as string | null) ?? null,
          created_at: String(row.m_created_at),
        },
        tier: (row.t_tier as CptTier | null) ?? null,
        series: (row.t_series as string | null) ?? null,
        topics: parseJsonStringArray(row.t_topics_json as string | null),
      });
    }
    return out;
  }

  listPassedSynthesesWithSources(): CptPassedSynthesisWithSources[] {
    if (!this.hasTable("syntheses") || !this.hasTable("synthesis_sources")) return [];
    const synRows = this.db
      .prepare("SELECT * FROM syntheses WHERE status = 'pass' ORDER BY topic_key ASC, attempt_no DESC, id DESC")
      .all() as unknown as CptSynthesisRecord[];

    const seenTopics = new Set<string>();
    const out: CptPassedSynthesisWithSources[] = [];
    const sourceStmt = this.db.prepare(`
      SELECT ss.material_id, m.cluster_id
      FROM synthesis_sources ss
      INNER JOIN materials m ON m.id = ss.material_id
      WHERE ss.synthesis_id = ?
      ORDER BY ss.source_order ASC
    `);

    for (const syn of synRows) {
      if (seenTopics.has(syn.topic_key)) continue;
      seenTopics.add(syn.topic_key);
      const sources = sourceStmt.all(syn.id) as Array<{ material_id: number; cluster_id: string }>;
      out.push({
        synthesis: {
          ...syn,
          id: Number(syn.id),
          run_id: Number(syn.run_id),
          attempt_no: Number(syn.attempt_no),
          char_count: Number(syn.char_count),
        },
        sourceMaterialIds: sources.map((s) => Number(s.material_id)),
        sourceClusterIds: sources.map((s) => s.cluster_id),
      });
    }
    return out;
  }

  listRewritesForReview(options: {
    views?: readonly CptRewriteView[];
    statuses?: readonly CptArtifactStatus[];
    runId?: number;
    limit?: number;
  } = {}): CptRewriteReviewRow[] {
    if (!this.hasTable("rewrites")) return [];
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (options.views && options.views.length > 0) {
      where.push(`r.view IN (${options.views.map(() => "?").join(", ")})`);
      params.push(...options.views);
    }
    if (options.statuses && options.statuses.length > 0) {
      where.push(`r.status IN (${options.statuses.map(() => "?").join(", ")})`);
      params.push(...options.statuses);
    }
    if (options.runId !== undefined) {
      where.push("r.run_id = ?");
      params.push(options.runId);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const limitSql = options.limit !== undefined ? " LIMIT ?" : "";
    if (options.limit !== undefined) params.push(options.limit);

    const rows = this.db
      .prepare(`
        SELECT
          r.id AS r_id, r.material_id AS r_material_id, r.run_id AS r_run_id, r.view AS r_view,
          r.attempt_no AS r_attempt_no, r.status AS r_status, r.content AS r_content,
          r.sha256 AS r_sha256, r.char_count AS r_char_count, r.rule_checks_json AS r_rule_checks_json,
          r.judge_verdict AS r_judge_verdict, r.judge_issues_json AS r_judge_issues_json,
          r.judge_feedback AS r_judge_feedback, r.created_at AS r_created_at, r.updated_at AS r_updated_at,
          m.id AS m_id, m.video_id AS m_video_id, m.video_key AS m_video_key, m.cluster_id AS m_cluster_id,
          m.source_group AS m_source_group, m.title AS m_title, m.upload_date AS m_upload_date,
          m.part_count AS m_part_count, m.content AS m_content, m.sha256 AS m_sha256,
          m.char_count AS m_char_count, m.source_path AS m_source_path, m.created_at AS m_created_at,
          t.tier AS t_tier, t.series AS t_series
        FROM rewrites r
        INNER JOIN materials m ON m.id = r.material_id
        LEFT JOIN material_tiers t ON t.material_id = m.id
        ${whereSql}
        ORDER BY r.id DESC${limitSql}
      `)
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      rewrite: {
        id: Number(row.r_id),
        material_id: Number(row.r_material_id),
        run_id: Number(row.r_run_id),
        view: row.r_view as CptRewriteView,
        attempt_no: Number(row.r_attempt_no),
        status: row.r_status as CptArtifactStatus,
        content: String(row.r_content),
        sha256: String(row.r_sha256),
        char_count: Number(row.r_char_count),
        rule_checks_json: String(row.r_rule_checks_json),
        judge_verdict: (row.r_judge_verdict as CptJudgeVerdict | null) ?? null,
        judge_issues_json: (row.r_judge_issues_json as string | null) ?? null,
        judge_feedback: (row.r_judge_feedback as string | null) ?? null,
        created_at: String(row.r_created_at),
        updated_at: String(row.r_updated_at),
      },
      material: {
        id: Number(row.m_id),
        video_id: String(row.m_video_id),
        video_key: String(row.m_video_key),
        cluster_id: String(row.m_cluster_id),
        source_group: String(row.m_source_group),
        title: String(row.m_title),
        upload_date: (row.m_upload_date as string | null) ?? null,
        part_count: Number(row.m_part_count),
        content: String(row.m_content),
        sha256: String(row.m_sha256),
        char_count: Number(row.m_char_count),
        source_path: (row.m_source_path as string | null) ?? null,
        created_at: String(row.m_created_at),
      },
      tier: (row.t_tier as CptTier | null) ?? null,
      series: (row.t_series as string | null) ?? null,
    }));
  }

  upsertMaterialTier(input: UpsertMaterialTierInput): number {
    return this.transaction(() => {
      const now = nowIso();
      this.db
        .prepare(`
          INSERT INTO material_tiers (
            material_id, run_id, tier, series, topics_json, reason, rule_flags_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(material_id) DO UPDATE SET
            run_id = excluded.run_id,
            tier = excluded.tier,
            series = excluded.series,
            topics_json = excluded.topics_json,
            reason = excluded.reason,
            rule_flags_json = excluded.rule_flags_json,
            updated_at = excluded.updated_at
        `)
        .run(
          input.materialId,
          input.runId,
          input.tier,
          input.series ?? null,
          JSON.stringify(input.topics ?? []),
          input.reason,
          JSON.stringify(input.ruleFlags ?? {}),
          now,
          now,
        );
      const row = this.db
        .prepare("SELECT id FROM material_tiers WHERE material_id = ?")
        .get(input.materialId) as { id: number };
      return row.id;
    });
  }

  createRewrite(input: CreateRewriteInput): number {
    return this.transaction(() => {
      const now = nowIso();
      const res = this.db
        .prepare(`
          INSERT INTO rewrites (
            material_id, run_id, view, attempt_no, status, content, sha256, char_count,
            rule_checks_json, judge_verdict, judge_issues_json, judge_feedback, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.materialId,
          input.runId,
          input.view,
          input.attemptNo ?? 1,
          input.status ?? "draft",
          input.content,
          sha256Hex(input.content),
          input.content.length,
          JSON.stringify(input.ruleChecks ?? {}),
          input.judgeVerdict ?? null,
          input.judgeIssues ? JSON.stringify(input.judgeIssues) : null,
          input.judgeFeedback ?? null,
          now,
          now,
        );
      return Number(res.lastInsertRowid);
    });
  }

  recordRewriteJudge(input: RecordRewriteJudgeInput): void {
    this.transaction(() => {
      this.db
        .prepare(`
          UPDATE rewrites
          SET status = ?,
              judge_verdict = ?,
              judge_issues_json = ?,
              judge_feedback = ?,
              updated_at = ?
          WHERE id = ?
        `)
        .run(
          input.verdict,
          input.verdict,
          JSON.stringify(input.issues),
          input.feedback ?? null,
          nowIso(),
          input.rewriteId,
        );
    });
  }

  createSynthesis(input: CreateSynthesisInput): number {
    if (input.sourceMaterialIds.length === 0) {
      throw new Error("跨篇综述至少需要关联 1 篇源材料（sourceMaterialIds 不能为空）");
    }
    return this.transaction(() => {
      const now = nowIso();
      const res = this.db
        .prepare(`
          INSERT INTO syntheses (
            run_id, topic_key, topic_title, attempt_no, status, content, sha256, char_count,
            rule_checks_json, judge_verdict, judge_issues_json, judge_feedback, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.runId,
          input.topicKey,
          input.topicTitle,
          input.attemptNo ?? 1,
          input.status ?? "draft",
          input.content,
          sha256Hex(input.content),
          input.content.length,
          JSON.stringify(input.ruleChecks ?? {}),
          input.judgeVerdict ?? null,
          input.judgeIssues ? JSON.stringify(input.judgeIssues) : null,
          input.judgeFeedback ?? null,
          now,
          now,
        );
      const synthesisId = Number(res.lastInsertRowid);
      const sourceStmt = this.db.prepare(
        "INSERT INTO synthesis_sources (synthesis_id, material_id, source_order) VALUES (?, ?, ?)",
      );
      input.sourceMaterialIds.forEach((materialId, idx) => {
        sourceStmt.run(synthesisId, materialId, idx + 1);
      });
      return synthesisId;
    });
  }

  recordSynthesisJudge(input: RecordSynthesisJudgeInput): void {
    this.transaction(() => {
      this.db
        .prepare(`
          UPDATE syntheses
          SET status = ?,
              judge_verdict = ?,
              judge_issues_json = ?,
              judge_feedback = ?,
              updated_at = ?
          WHERE id = ?
        `)
        .run(
          input.verdict,
          input.verdict,
          JSON.stringify(input.issues),
          input.feedback ?? null,
          nowIso(),
          input.synthesisId,
        );
    });
  }

  startModelCall(input: StartCptModelCallInput): number {
    return this.transaction(() => {
      const res = this.db
        .prepare(`
          INSERT INTO model_calls (
            run_id, material_id, rewrite_id, synthesis_id, role, status, input_refs_json, started_at
          ) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)
        `)
        .run(
          input.runId,
          input.materialId ?? null,
          input.rewriteId ?? null,
          input.synthesisId ?? null,
          input.role,
          JSON.stringify(input.inputRefs ?? {}),
          nowIso(),
        );
      return Number(res.lastInsertRowid);
    });
  }

  finishModelCall(
    callId: number,
    status: Exclude<CptCallStatus, "running">,
    outputText: string | null = null,
    error: string | null = null,
  ): void {
    this.transaction(() => {
      this.db
        .prepare(
          "UPDATE model_calls SET status = ?, output_text = ?, error = ?, finished_at = ? WHERE id = ?",
        )
        .run(status, outputText, error, nowIso(), callId);
    });
  }

  recordExportRun(input: RecordCptExportRunInput): number {
    return this.transaction(() => {
      const res = this.db
        .prepare(`
          INSERT INTO export_runs (
            run_id, export_kind, output_path, manifest_path, output_sha256,
            record_count, total_chars, est_tokens, filter_policy_json, stats_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.runId ?? null,
          input.exportKind,
          input.outputPath,
          input.manifestPath ?? null,
          input.outputSha256,
          input.recordCount,
          input.totalChars,
          input.estTokens,
          JSON.stringify(input.filterPolicy ?? {}),
          JSON.stringify(input.stats ?? {}),
          nowIso(),
        );
      return Number(res.lastInsertRowid);
    });
  }

  getSummary(): CptStatusSummary {
    const schemaVersion = this.getSchemaVersion();
    const materialRow = this.hasTable("materials")
      ? (this.db
          .prepare(
            "SELECT COUNT(*) AS materials, COUNT(DISTINCT video_key) AS videos, COUNT(DISTINCT cluster_id) AS clusters, COALESCE(SUM(char_count), 0) AS chars FROM materials",
          )
          .get() as { materials: number; videos: number; clusters: number; chars: number })
      : { materials: 0, videos: 0, clusters: 0, chars: 0 };

    const byTier: Record<CptTier, number> = { A: 0, B: 0, drop: 0 };
    if (this.hasTable("material_tiers")) {
      const tierRows = this.db
        .prepare("SELECT tier, COUNT(*) AS cnt FROM material_tiers GROUP BY tier")
        .all() as Array<{ tier: CptTier; cnt: number }>;
      for (const row of tierRows) {
        if (row.tier in byTier) byTier[row.tier] = Number(row.cnt);
      }
    }
    const tieredMaterials = byTier.A + byTier.B + byTier.drop;
    const totalMaterials = Number(materialRow.materials);

    const rewritesByView: Record<CptRewriteView, { total: number; passed: number }> = {
      v0_source: { total: 0, passed: 0 },
      v1_essay: { total: 0, passed: 0 },
      v2_notes: { total: 0, passed: 0 },
    };
    if (this.hasTable("rewrites")) {
      const rwRows = this.db
        .prepare(
          "SELECT view, COUNT(*) AS total, SUM(CASE WHEN status = 'pass' THEN 1 ELSE 0 END) AS passed FROM rewrites GROUP BY view",
        )
        .all() as Array<{ view: CptRewriteView; total: number; passed: number | null }>;
      for (const row of rwRows) {
        if (row.view in rewritesByView) {
          rewritesByView[row.view] = {
            total: Number(row.total),
            passed: Number(row.passed ?? 0),
          };
        }
      }
    }

    let syntheses = { total: 0, passed: 0 };
    if (this.hasTable("syntheses")) {
      const synRow = this.db
        .prepare(
          "SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'pass' THEN 1 ELSE 0 END) AS passed FROM syntheses",
        )
        .get() as { total: number; passed: number | null };
      syntheses = {
        total: Number(synRow.total),
        passed: Number(synRow.passed ?? 0),
      };
    }

    let exportRuns = 0;
    if (this.hasTable("export_runs")) {
      const expRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM export_runs").get() as { cnt: number };
      exportRuns = Number(expRow.cnt);
    }

    return {
      schemaVersion,
      totalMaterials,
      totalVideos: Number(materialRow.videos),
      totalClusters: Number(materialRow.clusters),
      totalChars: Number(materialRow.chars),
      tieredMaterials,
      untieredMaterials: Math.max(0, totalMaterials - tieredMaterials),
      byTier,
      rewritesByView,
      syntheses,
      exportRuns,
    };
  }
}
