import type { DatabaseSync } from "node:sqlite";
import { nonEmpty } from "../../shared/schema.js";
import type { QuestionMode, QuestionTaskSpec } from "../../shared/types.js";
import { extractVideoKey, normalizeText, nowIso, sha256Hex } from "../../shared/utils.js";
import { assertObjectJson, type MaterialRecord, type QuestionRecord } from "./schema-sql.js";

export interface InsertQuestionInput {
  id?: number;
  materialId: number;
  question: string;
  generationRunId?: number | null;
  questionMode?: QuestionMode;
  taskSpec?: QuestionTaskSpec | null;
  createdAt?: string;
}

// A completed call with no generated question is still processed for that profile.
const processed = `
  SELECT m.video_id, m.sha256, lower(coalesce(json_extract(r.config_json,'$.profile'),'legacy')) profile
  FROM questions q JOIN materials m ON m.id=q.material_id LEFT JOIN runs r ON r.id=q.generation_run_id
  UNION ALL
  SELECT m.video_id, m.sha256, lower(coalesce(json_extract(r.config_json,'$.profile'),'legacy'))
  FROM model_calls c JOIN materials m ON m.id=c.material_id JOIN runs r ON r.id=c.run_id
  WHERE c.role='question' AND c.status='completed'`;

export class CorpusRepository {
  constructor(private readonly db: DatabaseSync) {}

  getMaterialVideoKeyMap(): Map<number, { videoKey: string; videoId: string }> {
    const matRows = this.db.prepare("SELECT id, video_id FROM materials").all() as Array<{
      id: number;
      video_id: string;
    }>;
    const map = new Map<number, { videoKey: string; videoId: string }>();
    for (const row of matRows) {
      map.set(Number(row.id), { videoKey: extractVideoKey(row.video_id), videoId: row.video_id });
    }
    return map;
  }

  upsertMaterial(input: { videoId: string; content: string; sourcePath?: string | null; createdAt?: string }): MaterialRecord {
    const videoId = nonEmpty(input.videoId, "video_id");
    const content = normalizeText(input.content);
    nonEmpty(content, "material content");
    const sha256 = sha256Hex(content);
    const createdAt = input.createdAt ?? nowIso();
    const sourcePath = input.sourcePath ?? null;

    this.db.prepare(`
      INSERT OR IGNORE INTO materials (video_id, content, sha256, source_path, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(videoId, content, sha256, sourcePath, createdAt);

    const row = this.db.prepare(`
      SELECT id, video_id, content, sha256, source_path, created_at
      FROM materials
      WHERE video_id = ? AND sha256 = ?
    `).get(videoId, sha256) as unknown as MaterialRecord | undefined;
    if (!row) throw new Error(`无法读取材料记录：${videoId}`);
    return row;
  }

  insertQuestion(input: InsertQuestionInput): { record: QuestionRecord; inserted: boolean } {
    const question = nonEmpty(input.question, "question");
    const createdAt = input.createdAt ?? nowIso();
    const generationRunId = input.generationRunId ?? null;
    const questionMode: QuestionMode = input.questionMode ?? "direct";
    if (questionMode !== "direct" && questionMode !== "todo_plan" && questionMode !== "clarify_question") {
      throw new Error(`无效的 questionMode：${String(questionMode)}`);
    }
    const taskSpecJson = input.taskSpec !== undefined && input.taskSpec !== null
      ? assertObjectJson(input.taskSpec, "taskSpec")
      : null;

    const existing = this.db.prepare(`
      SELECT id, material_id, question, generation_run_id, question_mode, task_spec_json, created_at
      FROM questions
      WHERE material_id = ? AND question = ?
    `).get(input.materialId, question) as unknown as QuestionRecord | undefined;

    if (existing) {
      if (input.id !== undefined && existing.id !== input.id) {
        throw new Error(`问题已存在但 ID 不一致：期望 ${input.id}，实际 ${existing.id}`);
      }
      return { record: existing, inserted: false };
    }

    let insertedId: number;
    if (input.id !== undefined) {
      if (!Number.isSafeInteger(input.id) || input.id < 1) throw new Error("问题 ID 必须是正整数");
      this.db.prepare(`
        INSERT INTO questions (id, material_id, question, generation_run_id, question_mode, task_spec_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(input.id, input.materialId, question, generationRunId, questionMode, taskSpecJson, createdAt);
      insertedId = input.id;
    } else {
      const info = this.db.prepare(`
        INSERT INTO questions (material_id, question, generation_run_id, question_mode, task_spec_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(input.materialId, question, generationRunId, questionMode, taskSpecJson, createdAt);
      insertedId = Number(info.lastInsertRowid);
    }

    const record = this.db.prepare(`
      SELECT id, material_id, question, generation_run_id, question_mode, task_spec_json, created_at
      FROM questions WHERE id = ?
    `).get(insertedId) as unknown as QuestionRecord;
    return { record, inserted: true };
  }

  /** A SHA can identify several material rows and several independent profiles. */
  progressCounts() {
    // A newly seeded corpus has no outcomes. The primary count needs no SHA grouping.
    const summary = this.db.prepare(`
      SELECT (SELECT count(*) FROM materials) AS n,
             EXISTS(SELECT 1 FROM questions) OR EXISTS(SELECT 1 FROM model_calls) AS started
    `).get()!;
    const total = Number(summary.n);
    if (!summary.started) return { total, counts: new Map<string | null, number>() };

    const rows = this.db.prepare(`
      WITH weights AS (SELECT sha256, COUNT(*) n FROM materials GROUP BY sha256),
      seen AS (SELECT DISTINCT sha256, profile FROM (${processed}))
      SELECT profile, SUM(n) n FROM seen JOIN weights USING(sha256) GROUP BY profile
      UNION ALL SELECT NULL, total(n) FROM weights WHERE sha256 IN (SELECT sha256 FROM seen)
    `).all();
    return {
      total,
      counts: new Map(rows.map(row => [row.profile as string | null, Number(row.n)])),
    };
  }

  // Keep duplicates within the pending set. Batch de-duplication happens after limit.
  materialKeys(skipProcessedProfile?: string, limit = -1) {
    const where = skipProcessedProfile === undefined ? "" :
      `WHERE sha256 NOT IN (SELECT sha256 FROM (${processed}) WHERE profile = ?)`;
    const params = skipProcessedProfile === undefined ? [] : [skipProcessedProfile.trim().toLowerCase()];
    return this.db.prepare(`SELECT id, video_id AS videoId, sha256 FROM materials ${where} ORDER BY id LIMIT ?`)
      .all(...params, limit) as Array<{id:number; videoId:string; sha256:string}>;
  }

  readSelected(ids: number[]) {
    // json_each carries the chosen order without SQLite parameter-count limits.
    return this.db.prepare(`
      SELECT m.id, m.video_id AS videoId, m.content, m.sha256, m.source_path AS sourcePath
      FROM json_each(?) selected CROSS JOIN materials m ON m.id=selected.value
      ORDER BY selected.key
    `).all(JSON.stringify(ids)) as Array<{
      id:number; videoId:string; content:string; sha256:string; sourcePath:string|null;
    }>;
  }

  listProcessedVideoRows(profile?: string): Array<{ video_id: string; sha256: string }> {
    const filter = profile === undefined ? "" : " WHERE profile = ?";
    const sql = `SELECT DISTINCT video_id, sha256 FROM (${processed})${filter} ORDER BY video_id, sha256`;
    return this.db.prepare(sql).all(...(profile === undefined ? [] : [profile.trim().toLowerCase()])) as
      Array<{ video_id: string; sha256: string }>;
  }

  listAllMaterials(): Array<{ id: number; video_id: string; content: string; sha256: string; source_path: string | null }> {
    return this.db.prepare(
      "SELECT id, video_id, content, sha256, source_path FROM materials ORDER BY id",
    ).all() as Array<{ id: number; video_id: string; content: string; sha256: string; source_path: string | null }>;
  }

  listQuestionIdsForMaterialRun(materialId: number, generationRunId: number): number[] {
    const rows = this.db.prepare(
      "SELECT id FROM questions WHERE material_id = ? AND generation_run_id = ? ORDER BY id",
    ).all(materialId, generationRunId) as Array<{ id: number }>;
    return rows.map((r) => Number(r.id));
  }
}
