import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { nowIso } from "../../shared/utils.js";
import type {
  BatchKind, BatchStatus, BatchRecord, BatchResultRecord, BatchState,
  BeginBatchInput, SaveBatchResultInput, DifficultyLevel,
} from "./types.js";

export type {
  BatchKind, BatchStatus, BatchRecord, BatchResultRecord, BatchState, BeginBatchInput, SaveBatchResultInput,
} from "./types.js";

export const BATCH_TABLES = ["evaluation_batches", "evaluation_batch_results", "evaluation_batch_state"] as const;

export function ensureBatchSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS evaluation_batches (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('calibration','grading')),
      object_id INTEGER NOT NULL,
      spec_json TEXT NOT NULL,
      spec_hash TEXT NOT NULL,
      input_hash TEXT NOT NULL,
      target_ids_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','running','failed','interrupted','completed','abandoned')),
      owner_token TEXT NOT NULL,
      error TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_batch_pending
      ON evaluation_batches(kind,object_id) WHERE status NOT IN ('completed','abandoned');
    CREATE TABLE IF NOT EXISTS evaluation_batch_results (
      batch_id INTEGER NOT NULL REFERENCES evaluation_batches(id),
      target_id INTEGER NOT NULL,
      stage TEXT NOT NULL CHECK(stage IN ('bare','score')),
      data_json TEXT NOT NULL,
      call_id INTEGER REFERENCES agent_calls(id),
      raw TEXT,
      PRIMARY KEY(batch_id,target_id,stage)
    );
    CREATE TABLE IF NOT EXISTS evaluation_batch_state (
      kind TEXT NOT NULL,
      object_id INTEGER NOT NULL,
      published_id INTEGER REFERENCES evaluation_batches(id),
      pending_id INTEGER REFERENCES evaluation_batches(id),
      PRIMARY KEY(kind,object_id)
    );
    CREATE TRIGGER IF NOT EXISTS batch_spec_immutable
      BEFORE UPDATE OF kind,object_id,spec_json,spec_hash,input_hash,target_ids_json ON evaluation_batches
      BEGIN SELECT RAISE(ABORT,'batch_spec_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS batch_completed_immutable
      BEFORE UPDATE ON evaluation_batches WHEN OLD.status IN ('completed','abandoned')
      BEGIN SELECT RAISE(ABORT,'batch_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS batch_delete_immutable BEFORE DELETE ON evaluation_batches
      BEGIN SELECT RAISE(ABORT,'batch_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS batch_result_insert_guard BEFORE INSERT ON evaluation_batch_results
      WHEN (SELECT status FROM evaluation_batches WHERE id=NEW.batch_id) IN ('completed','abandoned')
      BEGIN SELECT RAISE(ABORT,'batch_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS batch_result_update_guard BEFORE UPDATE ON evaluation_batch_results
      WHEN (SELECT status FROM evaluation_batches WHERE id=OLD.batch_id) IN ('completed','abandoned')
      BEGIN SELECT RAISE(ABORT,'batch_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS batch_result_delete_guard BEFORE DELETE ON evaluation_batch_results
      WHEN (SELECT status FROM evaluation_batches WHERE id=OLD.batch_id) IN ('completed','abandoned')
      BEGIN SELECT RAISE(ABORT,'batch_immutable'); END;
  `);
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => [key, canonical(v)]));
  }
  return value;
}

function fail(code: string): never {
  throw new Error(`[${code}]`);
}

export class EvalBatchRepo {
  constructor(private readonly db: DatabaseSync, private readonly owner: () => string) {}

  private available(): boolean {
    return !!this.db.prepare("SELECT name FROM sqlite_master WHERE name='evaluation_batches'").get();
  }

  getBatch(id: number): BatchRecord | undefined {
    if (!this.available()) return undefined;
    const row = this.db.prepare("SELECT * FROM evaluation_batches WHERE id=?").get(id);
    if (!row) return undefined;
    return {
      id: Number(row.id),
      kind: String(row.kind) as BatchKind,
      objectId: Number(row.object_id),
      spec: JSON.parse(String(row.spec_json)),
      specHash: String(row.spec_hash),
      inputHash: String(row.input_hash),
      targetIds: JSON.parse(String(row.target_ids_json)),
      status: String(row.status) as BatchStatus,
      error: row.error === null ? null : String(row.error),
      createdAt: String(row.created_at),
      completedAt: row.completed_at === null ? null : String(row.completed_at),
    };
  }

  /** Fingerprint the complete input scope, including failed predictions excluded from grading. */
  getBatchInputHash(kind: BatchKind, objectId: number, targetIds: number[]): string {
    if (kind === "grading") return this.gradingInputHash(objectId, targetIds);
    const probe = this.db.prepare(`
      SELECT id,source_material_id,probe_type,persona,target_turns,question,anchor,trap
      FROM probes WHERE id=?
    `).get(objectId);
    if (!probe || targetIds.length !== Number(probe.target_turns)
      || targetIds.some((id, i) => id !== i + 1)) fail("batch_target_invalid");
    const turns = targetIds.map(id => {
      const row = this.db.prepare(`
        SELECT turn_no,expected_behavior,tactic,user_content,reference_answer,rubric_json
        FROM probe_turns WHERE probe_id=? AND turn_no=?
      `).get(objectId, id);
      if (!row) fail("batch_input_invalid");
      return row;
    });
    return hash([probe, turns]);
  }

  private gradingInputHash(evalRunId: number, targetIds: number[]): string {
    if (!this.db.prepare("SELECT id FROM eval_runs WHERE id=?").get(evalRunId)) fail("batch_object_invalid");
    const predictions = this.db.prepare(`
      SELECT id,eval_run_id,suite_item_id,turn_no,input_json,output_text,error
      FROM eval_predictions WHERE eval_run_id=? ORDER BY suite_item_id,turn_no
    `).all(evalRunId);
    const validIds = predictions.filter(row => !row.error && String(row.output_text ?? "").trim())
      .map(row => Number(row.id));
    if (targetIds.length !== validIds.length || new Set(targetIds).size !== targetIds.length
      || targetIds.some(id => !validIds.includes(id))) fail("batch_target_invalid");
    return hash([targetIds, predictions]);
  }

  private valid(batch: BatchRecord): boolean {
    if (hash(canonical(batch.spec)) !== batch.specHash) return false;
    try {
      return this.getBatchInputHash(batch.kind, batch.objectId, batch.targetIds) === batch.inputHash;
    } catch {
      return false;
    }
  }

  getBatchState(kind: BatchKind, objectId: number): BatchState {
    const row = this.available()
      ? this.db.prepare("SELECT * FROM evaluation_batch_state WHERE kind=? AND object_id=?").get(kind, objectId)
      : undefined;
    const pending = row?.pending_id ? this.getBatch(Number(row.pending_id)) ?? null : null;
    const candidate = row?.published_id ? this.getBatch(Number(row.published_id)) ?? null : null;
    const published = candidate && this.valid(candidate) ? candidate : null;
    const legacy = kind === "grading"
      ? this.db.prepare(`SELECT 1 FROM eval_scores s JOIN eval_predictions p ON p.id=s.prediction_id
          WHERE p.eval_run_id=? LIMIT 1`).get(objectId)
      : this.db.prepare("SELECT 1 FROM probe_calibrations WHERE probe_id=? LIMIT 1").get(objectId);
    return {
      pending,
      published,
      provenance: published ? "verified" : row ? "unavailable" : legacy ? "legacy_unverified" : "unavailable",
      ...(candidate && !published ? { invalidated: true } : {}),
    };
  }

  beginBatch(input: BeginBatchInput): BatchRecord {
    if (hash(canonical(input.spec)) !== input.specHash) fail("batch_spec_hash_invalid");
    if (new Set(input.targetIds).size !== input.targetIds.length
      || this.getBatchInputHash(input.kind, input.objectId, input.targetIds) !== input.inputHash) {
      fail("batch_input_conflict");
    }
    const state = this.getBatchState(input.kind, input.objectId);
    if (state.pending) {
      if (state.pending.specHash !== input.specHash || state.pending.inputHash !== input.inputHash) {
        fail("batch_spec_conflict");
      }
      return this.resumeBatch(state.pending.id, { specHash: input.specHash, inputHash: input.inputHash });
    }
    const id = Number(this.db.prepare(`
      INSERT INTO evaluation_batches
        (kind,object_id,spec_json,spec_hash,input_hash,target_ids_json,status,owner_token,created_at)
      VALUES(?,?,?,?,?,?,'pending',?,?)
    `).run(input.kind, input.objectId, JSON.stringify(input.spec), input.specHash, input.inputHash,
      JSON.stringify(input.targetIds), this.owner(), nowIso()).lastInsertRowid);
    this.db.prepare(`
      INSERT INTO evaluation_batch_state(kind,object_id,pending_id) VALUES(?,?,?)
      ON CONFLICT(kind,object_id) DO UPDATE SET pending_id=excluded.pending_id
    `).run(input.kind, input.objectId, id);
    return this.getBatch(id)!;
  }

  private writable(id: number): BatchRecord {
    const batch = this.getBatch(id);
    if (!batch) fail("batch_missing");
    if (batch.status === "completed" || batch.status === "abandoned") fail("batch_immutable");
    const row = this.db.prepare("SELECT owner_token FROM evaluation_batches WHERE id=?").get(id)!;
    if (row.owner_token !== this.owner()) fail("batch_owner_conflict");
    const state = this.getBatchState(batch.kind, batch.objectId);
    if (state.pending?.id !== id) fail("batch_owner_conflict");
    if (!this.valid(batch)) fail("batch_input_conflict");
    return batch;
  }

  resumeBatch(id: number, expected: { specHash?: string; inputHash?: string } = {}): BatchRecord {
    const batch = this.getBatch(id);
    if (!batch) fail("batch_missing");
    if (batch.status === "abandoned") fail("batch_immutable");
    if ((expected.specHash !== undefined && batch.specHash !== expected.specHash)
      || (expected.inputHash !== undefined && batch.inputHash !== expected.inputHash)) fail("batch_spec_conflict");
    if (!this.valid(batch)) fail("batch_input_conflict");
    if (batch.status !== "completed") {
      if (this.getBatchState(batch.kind, batch.objectId).pending?.id !== id) fail("batch_owner_conflict");
      this.db.prepare("UPDATE evaluation_batches SET owner_token=?,status='running',error=NULL WHERE id=?")
        .run(this.owner(), id);
    }
    return this.getBatch(id)!;
  }

  listBatchResults(id: number): BatchResultRecord[] {
    if (!this.available()) return [];
    return this.db.prepare(`
      SELECT * FROM evaluation_batch_results WHERE batch_id=? ORDER BY target_id,stage
    `).all(id).map(row => ({
      targetId: Number(row.target_id),
      stage: String(row.stage) as "bare" | "score",
      data: JSON.parse(String(row.data_json)),
      callId: row.call_id === null ? null : Number(row.call_id),
      raw: row.raw === null ? null : String(row.raw),
    }));
  }

  saveBatchResult(input: Omit<SaveBatchResultInput, "callId" | "raw"> & { callId?: number | null; raw?: string | null }): void {
    const batch = this.writable(input.batchId);
    if (!batch.targetIds.includes(input.targetId) || (batch.kind === "grading" && input.stage !== "score")) {
      fail("batch_target_invalid");
    }
    this.validateResultIdentity(batch, input.targetId, input.data);
    if (input.callId != null) {
      const call = this.db.prepare("SELECT role,input_refs_json FROM agent_calls WHERE id=?").get(input.callId);
      if (!call) fail("batch_call_invalid");
      const refs = JSON.parse(String(call.input_refs_json)) as Record<string, unknown>;
      const expectedRole = input.stage === "bare" ? "bare_answer" : "eval_grader";
      if (call.role !== expectedRole
        || (refs.batch_id !== undefined && refs.batch_id !== batch.id)
        || (batch.kind === "grading" && refs.prediction_id !== input.targetId)
        || (batch.kind === "calibration" && (refs.probe_id !== batch.objectId || refs.turn_no !== input.targetId))) {
        fail("batch_call_invalid");
      }
      this.db.prepare("UPDATE agent_calls SET output_text=?,ended_at=?,error=NULL WHERE id=?")
        .run(input.raw ?? JSON.stringify(input.data), nowIso(), input.callId);
    }
    this.db.prepare(`
      INSERT INTO evaluation_batch_results(batch_id,target_id,stage,data_json,call_id,raw) VALUES(?,?,?,?,?,?)
      ON CONFLICT(batch_id,target_id,stage) DO UPDATE SET
        data_json=excluded.data_json,call_id=excluded.call_id,raw=excluded.raw
    `).run(input.batchId, input.targetId, input.stage, JSON.stringify(input.data), input.callId ?? null, input.raw ?? null);
  }

  private validateResultIdentity(batch: BatchRecord, targetId: number, data: Record<string, unknown>): void {
    if (batch.kind === "grading" && data.predictionId !== undefined && data.predictionId !== targetId) {
      fail("batch_target_invalid");
    }
    if (batch.kind === "calibration"
      && ((data.probeId !== undefined && data.probeId !== batch.objectId)
        || (data.turnNo !== undefined && data.turnNo !== targetId))) fail("batch_target_invalid");
  }

  publishBatch(id: number, options: { difficulty?: DifficultyLevel } = {}): void {
    const prior = this.getBatch(id);
    if (prior?.status === "completed") {
      if (!this.valid(prior)) fail("batch_input_conflict");
      return;
    }
    const batch = this.writable(id);
    this.assertComplete(batch);
    if (batch.kind === "calibration" && !options.difficulty) fail("batch_difficulty_required");
    this.db.prepare("UPDATE evaluation_batches SET status='completed',completed_at=?,error=NULL WHERE id=?")
      .run(nowIso(), id);
    this.db.prepare(`
      UPDATE evaluation_batch_state SET published_id=?,pending_id=NULL
      WHERE kind=? AND object_id=? AND pending_id=?
    `).run(id, batch.kind, batch.objectId, id);
    if (batch.kind === "calibration") {
      this.db.prepare("UPDATE probes SET difficulty=? WHERE id=?").run(options.difficulty!, batch.objectId);
    }
  }

  private assertComplete(batch: BatchRecord): void {
    const rows = this.listBatchResults(batch.id);
    for (const target of batch.targetIds) {
      const score = rows.find(row => row.targetId === target && row.stage === "score");
      if (!score || typeof score.data.score !== "number" || !Number.isFinite(score.data.score)
        || typeof score.data.behaviorOk !== "boolean") fail("batch_incomplete");
      if (batch.kind === "calibration" && typeof score.data.bareAnswer !== "string"
        && !rows.some(row => row.targetId === target && row.stage === "bare" && typeof row.data.bareAnswer === "string")) {
        fail("batch_incomplete");
      }
    }
  }

  failBatch(id: number, status: "failed" | "interrupted", message: string): void {
    this.writable(id);
    this.db.prepare("UPDATE evaluation_batches SET status=?,error=? WHERE id=?").run(status, message, id);
  }

  abandonBatch(id: number): void {
    const batch = this.getBatch(id);
    if (!batch) fail("batch_missing");
    if (batch.status === "abandoned") return;
    if (batch.status === "completed") fail("batch_immutable");
    // Abandonment must remain possible after input mutation; the TaskSession still owns this transaction.
    if (this.getBatchState(batch.kind, batch.objectId).pending?.id !== id) fail("batch_owner_conflict");
    this.db.prepare("UPDATE evaluation_batches SET status='abandoned',owner_token=? WHERE id=?").run(this.owner(), id);
    this.db.prepare(`
      UPDATE evaluation_batch_state SET pending_id=NULL WHERE kind=? AND object_id=? AND pending_id=?
    `).run(batch.kind, batch.objectId, id);
  }
}
