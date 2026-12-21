import { readProductionTurns, type RawResultTurnRow } from "../sft/production/turns.js";
import { readAttemptSteps } from "../shared/attempt-steps.js";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createMergedExportPolicy, groupResults, selectVersions, type ExportRunCandidate } from "../sft/export-policy.js";
import { nonEmpty } from "../shared/schema.js";
import { TaskSession, ensureRunOwnerColumn } from "../shared/task-store.js";
import { type DedupPolicy, type ToolStep } from "../shared/types.js";
import { extractVideoKey, nowIso } from "../shared/utils.js";
import {
  SOURCE_PROFILES,
  countContentChars,
  inferThinkTier,
  normalizeSourceProfile,
  parseProfileFilter,
  type ProfileFilter,
  type SourceProfile,
  type ThinkTier,
} from "./checks.js";

export type CotRunStatus = "running" | "completed" | "interrupted" | "error";
export type CotTraceStatus = "running" | "completed" | "error" | "interrupted";
export type CotTraceDecision = "pass" | "drop";

export interface CotRunRecord {
  id: number;
  status: CotRunStatus;
  writer_model: string;
  judge_model: string | null;
  config_json: string;
  prompts_json: string;
  skills_json: string;
  started_at: string;
  finished_at: string | null;
  error: string | null;
}

export interface CotTraceRecord {
  id: number;
  cot_run_id: number;
  attempt_id: number;
  result_id: number;
  turn_no: number;
  length_tier: ThinkTier;
  status: CotTraceStatus;
  decision: CotTraceDecision | null;
  rewrite_count: number;
  reasoning: string | null;
  checks_json: string | null;
  raw_output: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface HistoryTurnMessage {
  role: "user" | "assistant";
  content: string;
}

export interface CandidateTurn {
  resultId: number;
  sourceRunId: number;
  sourceProfile: SourceProfile;
  questionId: number;
  materialId: number;
  videoId: string;
  videoKey: string;
  turnCount: number;
  turnNo: number;
  attemptId: number;
  question: string;
  answer: string;
  answerCharCount: number;
  lengthTier: ThinkTier;
  history: HistoryTurnMessage[];
  toolSteps?: ToolStep[];
}

export interface CandidateTurnQueryOptions {
  allFormal?: boolean;
  runIds?: number[];
  excludeRunIds?: number[];
  profile?: ProfileFilter;
  tiers?: ThinkTier[];
  dedup?: DedupPolicy;
  minTurns?: number;
  maxTurns?: number;
  onlyMissing?: boolean;
  missingAgainstRunId?: number;
  missingAgainstCombo?: string;
  passedAttempts?: ReadonlyMap<number, unknown>;
}

export interface TraceWithContext {
  trace: CotTraceRecord;
  sourceRunId: number;
  sourceProfile: SourceProfile;
  questionId: number;
  materialId: number;
  videoId: string;
  videoKey: string;
  turnCount: number;
  question: string;
  answer: string;
  history: HistoryTurnMessage[];
  toolSteps?: ToolStep[];
}

export interface ProfileStatusCount {
  results: number;
  turns: number;
  missingTurns: number;
}

export interface CotStatusSummary {
  candidateResults: number;
  candidateTurns: number;
  missingTurns: number;
  byProfile: Record<SourceProfile, ProfileStatusCount>;
  byTier: Record<ThinkTier, number>;
  byTurnNo: Record<number, number>;
  cotRuns: Array<{
    id: number;
    status: CotRunStatus;
    writerModel: string;
    judgeModel: string | null;
    startedAt: string;
    finishedAt: string | null;
    total: number;
    passed: number;
    dropped: number;
    errored: number;
  }>;
}

// Production turns are derived from immutable accepted messages, not legacy
// attempts/results. Validate their compound identity in startTrace instead.
const cotSchema = (production: boolean) => `
CREATE TABLE IF NOT EXISTS cot_runs (
  id INTEGER PRIMARY KEY,
  status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'interrupted', 'error')),
  writer_model TEXT NOT NULL CHECK(length(trim(writer_model)) > 0),
  judge_model TEXT,
  config_json TEXT NOT NULL CHECK(json_valid(config_json) AND json_type(config_json) = 'object'),
  prompts_json TEXT NOT NULL CHECK(json_valid(prompts_json) AND json_type(prompts_json) = 'object'),
  skills_json TEXT NOT NULL CHECK(json_valid(skills_json) AND json_type(skills_json) = 'array'),
  started_at TEXT NOT NULL CHECK(length(trim(started_at)) > 0),
  finished_at TEXT,
  error TEXT
);

CREATE TABLE IF NOT EXISTS cot_traces (
  id INTEGER PRIMARY KEY,
  cot_run_id INTEGER NOT NULL REFERENCES cot_runs(id),
  attempt_id INTEGER NOT NULL ${production ? "" : "REFERENCES attempts(id)"},
  result_id INTEGER NOT NULL ${production ? "" : "REFERENCES results(id)"},
  turn_no INTEGER NOT NULL CHECK(turn_no >= 1),
  length_tier TEXT NOT NULL CHECK(length_tier IN ('short', 'medium', 'long')),
  status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'error', 'interrupted')),
  decision TEXT CHECK(decision IS NULL OR decision IN ('pass', 'drop')),
  rewrite_count INTEGER NOT NULL DEFAULT 0 CHECK(rewrite_count >= 0),
  reasoning TEXT CHECK(reasoning IS NULL OR length(trim(reasoning)) > 0),
  checks_json TEXT CHECK(checks_json IS NULL OR (json_valid(checks_json) AND json_type(checks_json) = 'object')),
  raw_output TEXT,
  error TEXT,
  created_at TEXT NOT NULL CHECK(length(trim(created_at)) > 0),
  finished_at TEXT,
  UNIQUE(cot_run_id, attempt_id),
  CHECK(
    decision IS NULL OR
    (decision = 'pass' AND status = 'completed' AND reasoning IS NOT NULL) OR
    (decision = 'drop' AND status = 'completed')
  )
);

CREATE INDEX IF NOT EXISTS idx_cot_traces_run_id ON cot_traces(cot_run_id);
CREATE INDEX IF NOT EXISTS idx_cot_traces_attempt_id ON cot_traces(attempt_id);
CREATE INDEX IF NOT EXISTS idx_cot_traces_result_turn ON cot_traces(result_id, turn_no);
`;

const resultTurnsSql = `
  SELECT r.id AS result_id,
         i.run_id,
         COALESCE(json_extract(ru.config_json, '$.profile'), 'standard') AS source_profile,
         q.id AS question_id,
         q.material_id,
         m.video_id,
         r.turn_count,
         t.turn_no,
         a.id AS attempt_id,
         COALESCE(t.user_content, q.question) AS user_content,
         a.answer AS assistant_content
  FROM results r
  JOIN run_items i ON i.id = r.run_item_id
  JOIN runs ru ON ru.id = i.run_id
  JOIN questions q ON q.id = i.question_id
  JOIN materials m ON m.id = q.material_id
  JOIN turns t ON t.run_item_id = i.id AND t.status = 'pass'
  JOIN attempts a ON a.id = t.passed_attempt_id
`;

export class CotStore {
  private readonly db: DatabaseSync;
  readonly readOnly: boolean;
  private readonly task?: TaskSession;
  readonly production: boolean;
  private readonly selected = new Map<number, RawResultTurnRow>();

  constructor(readonly databasePath: string, options: { readOnly?: boolean; busyTimeoutMs?: number } = {}) {
    this.readOnly = options.readOnly ?? false;
    if (!this.readOnly && databasePath !== ":memory:") {
      mkdirSync(dirname(databasePath), { recursive: true });
    }
    this.db = new DatabaseSync(databasePath, { readOnly: this.readOnly });
    try {
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? 15000};`);
      this.production = this.hasTable("outcomes") && this.hasTable("batches") && this.hasTable("sources");
      if (!this.readOnly) {
        this.task = new TaskSession(this.db, "cot");
        if (databasePath !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL;");
        this.task.mutate(() => {
          this.db.exec(cotSchema(this.production));
          ensureRunOwnerColumn(this.db, "cot_runs");
        });
      }
    } catch (error) {
      try { this.task?.release(); } finally { this.db.close(); }
      throw error;
    }
  }

  get signal(): AbortSignal | undefined { return this.task?.signal; }

  abort(reason?: unknown): void { this.task?.abort(reason); }

  close(): void {
    try { this.task?.release(); } finally { this.db.close(); }
  }

  transaction<T>(fn: () => T): T {
    if (!this.task) throw new Error("只读 Store 不执行写事务");
    return this.task.mutate(fn);
  }

  hasTable(name: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) as { found: number } | undefined;
    return row !== undefined;
  }

  recoverInterruptedRuns(finishedAt = nowIso()): { runs: number; traces: number } {
    if (this.readOnly || !this.hasTable("cot_runs")) {
      return { runs: 0, traces: 0 };
    }
    return this.transaction(() => {
      const runs = Number(
        this.db
          .prepare(
            `UPDATE cot_runs
             SET status = 'interrupted',
                 finished_at = COALESCE(finished_at, ?),
                 error = COALESCE(error, '进程中断，启动恢复标记为 interrupted')
             WHERE status = 'running' AND (owner_token IS NULL OR owner_token != ?)`,
          )
          .run(finishedAt, this.task?.ownerToken ?? "").changes,
      );
      const traces = Number(
        this.db
          .prepare(
            `UPDATE cot_traces
             SET status = 'interrupted',
                 finished_at = COALESCE(finished_at, ?),
                 error = COALESCE(error, '进程中断，启动恢复标记为 interrupted')
             WHERE status = 'running' AND cot_run_id IN (SELECT id FROM cot_runs WHERE owner_token IS NULL OR owner_token != ?)`,
          )
          .run(finishedAt, this.task?.ownerToken ?? "").changes,
      );
      return { runs, traces };
    });
  }

  /** Finalize only in-flight traces after actual worker cleanup. */
  interruptOwnedRun(runId: number, error?: string): { traces: number } {
    return this.transaction(() => {
      const owned = this.db.prepare("SELECT id FROM cot_runs WHERE id = ? AND owner_token = ?").get(runId, this.task!.ownerToken);
      if (!owned) throw new Error("运行不属于当前写会话 [database_owner_lost]");
      const result = this.db.prepare(`UPDATE cot_traces SET status='interrupted', finished_at=COALESCE(finished_at, ?), error=COALESCE(error, ?)
        WHERE status='running' AND cot_run_id=?`).run(nowIso(), error ?? null, runId);
      return { traces: Number(result.changes) };
    });
  }

  createCotRun(input: {
    writerModel: string;
    judgeModel: string | null;
    config: Record<string, unknown>;
    prompts: Record<string, unknown>;
    skills: unknown[];
    startedAt?: string;
  }): number {
    return this.transaction(() => {
      const startedAt = input.startedAt ?? nowIso();
      const res = this.db
        .prepare(
          `INSERT INTO cot_runs
             (status, writer_model, judge_model, config_json, prompts_json, skills_json, started_at, owner_token)
           VALUES ('running', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          nonEmpty(input.writerModel, "writerModel"),
          input.judgeModel ? nonEmpty(input.judgeModel, "judgeModel") : null,
          JSON.stringify(input.config),
          JSON.stringify(input.prompts),
          JSON.stringify(input.skills),
          startedAt,
          this.task?.ownerToken ?? null,
        );
      return Number(res.lastInsertRowid);
    });
  }

  finishCotRun(runId: number, status: Exclude<CotRunStatus, "running">, error?: string | null): void {
    return this.transaction(() => {
      this.db
        .prepare(
          `UPDATE cot_runs
           SET status = ?, finished_at = ?, error = ?
           WHERE id = ?`,
        )
        .run(status, nowIso(), error ?? null, runId);
    });
  }

  startTrace(input: {
    cotRunId: number;
    attemptId: number;
    resultId: number;
    turnNo: number;
    lengthTier: ThinkTier;
  }): number {
    if (this.production) {
      const row = this.selected.get(input.attemptId);
      if (!row || row.result_id !== input.resultId || row.turn_no !== input.turnNo)
        throw Error("未选中的 SFT 对话轮次");
    }
    return this.transaction(() => {
      const res = this.db
        .prepare(
          `INSERT INTO cot_traces
             (cot_run_id, attempt_id, result_id, turn_no, length_tier, status, created_at)
           VALUES (?, ?, ?, ?, ?, 'running', ?)`,
        )
        .run(input.cotRunId, input.attemptId, input.resultId, input.turnNo, input.lengthTier, nowIso());
      return Number(res.lastInsertRowid);
    });
  }

  completeTrace(
    traceId: number,
    input: {
      status: "completed" | "error";
      decision: CotTraceDecision | null;
      rewriteCount: number;
      reasoning: string | null;
      checks: Record<string, unknown> | null;
      rawOutput: string | null;
      error?: string | null;
    },
  ): void {
    return this.transaction(() => {
      this.db
        .prepare(
          `UPDATE cot_traces
           SET status = ?,
               decision = ?,
               rewrite_count = ?,
               reasoning = ?,
               checks_json = ?,
               raw_output = ?,
               error = ?,
               finished_at = ?
           WHERE id = ?`,
        )
        .run(
          input.status,
          input.decision,
          input.rewriteCount,
          input.reasoning && input.reasoning.trim() ? input.reasoning.trim() : null,
          input.checks ? JSON.stringify(input.checks) : null,
          input.rawOutput,
          input.error ?? null,
          nowIso(),
          traceId,
        );
    });
  }

  getCotRun(runId: number): CotRunRecord | undefined {
    if (!this.hasTable("cot_runs")) return undefined;
    return this.db
      .prepare(
        `SELECT id, status, writer_model, judge_model, config_json, prompts_json, skills_json, started_at, finished_at, error
         FROM cot_runs WHERE id = ?`,
      )
      .get(runId) as unknown as CotRunRecord | undefined;
  }

  listCotRuns(): CotRunRecord[] {
    if (!this.hasTable("cot_runs")) return [];
    return this.db
      .prepare(
        `SELECT id, status, writer_model, judge_model, config_json, prompts_json, skills_json, started_at, finished_at, error
         FROM cot_runs ORDER BY id`,
      )
      .all() as unknown as CotRunRecord[];
  }

  getLatestCotRunId(): number | undefined {
    if (!this.hasTable("cot_runs")) return undefined;
    const row = this.db
      .prepare("SELECT id FROM cot_runs ORDER BY id DESC LIMIT 1")
      .get() as { id: number } | undefined;
    return row ? Number(row.id) : undefined;
  }

  private passedFilter(runId?: number, combo?: string) {
    let sql = "status='completed' AND decision='pass' AND reasoning IS NOT NULL";
    const params: (number | string)[] = [];
    if (runId !== undefined) {
      sql += " AND cot_run_id=?";
      params.push(runId);
    }
    if (combo !== undefined) {
      sql += " AND cot_run_id IN (SELECT id FROM cot_runs WHERE json_extract(config_json,'$.combo')=?)";
      params.push(combo);
    }
    return { sql, params };
  }

  /** Returns a map from attempt_id -> passed reasoning string for a specific CoT run (or latest passed across all runs). */
  getPassedCotMap(cotRunId?: number, combo?: string): Map<number, { reasoning: string; cotRunId: number; traceId: number; lengthTier: ThinkTier }> {
    const map = new Map<number, { reasoning: string; cotRunId: number; traceId: number; lengthTier: ThinkTier }>();
    if (!this.hasTable("cot_traces")) return map;

    const { sql, params } = this.passedFilter(cotRunId, combo);
    const rows = this.db.prepare(`
      SELECT id, cot_run_id, attempt_id, length_tier, reasoning FROM cot_traces
      WHERE ${sql} ORDER BY cot_run_id, id
    `).iterate(...params);
    for (const row of rows) {
      map.set(Number(row.attempt_id), {
        reasoning: String(row.reasoning),
        cotRunId: Number(row.cot_run_id),
        traceId: Number(row.id),
        lengthTier: row.length_tier as ThinkTier,
      });
    }
    return map;
  }

  queryExportRuns(): ExportRunCandidate[] {
    if (this.production) {
      return this.db.prepare("SELECT id, summary IS NULL OR json_extract(summary,'$.interrupted') AS pending FROM batches ORDER BY id").all().map(row => ({
        id: Number(row.id), kind: "answer_judge", status: row.pending ? "interrupted" : "completed",
        config: { profile: "production" }, exportPolicy: { training_enabled: true },
      }));
    }
    if (!this.hasTable("runs")) return [];
    const rows = this.db.prepare("SELECT id, kind, status, import_key, config_json, export_policy_json FROM runs ORDER BY id").all() as Array<{
      id: number;
      kind: string;
      status: string;
      import_key: string | null;
      config_json: string;
      export_policy_json: string;
    }>;
    return rows.map((row) => ({
      id: Number(row.id),
      kind: row.kind,
      status: row.status,
      importKey: row.import_key,
      config: JSON.parse(row.config_json),
      exportPolicy: JSON.parse(row.export_policy_json),
    }));
  }

  /**
   * Queries formal passed SFT turns from the unified SQLite DB, applying run selection,
   * per-question dedup, and optional `--only-missing` filtering against existing passed `cot_traces`.
   */
  private selectedDialogues(options: CandidateTurnQueryOptions): RawResultTurnRow[][] {
    if (!this.production && (!this.hasTable("results") || !this.hasTable("runs"))) {
      return [];
    }
    const allFormal = options.allFormal ?? (options.runIds === undefined || options.runIds.length === 0);
    const profileFilter: ProfileFilter = parseProfileFilter(options.profile);
    const dedup: DedupPolicy = options.dedup ?? "latest";

    const candidateRunIds = createMergedExportPolicy({
      allFormal,
      runIds: options.runIds,
      excludeRunIds: options.excludeRunIds,
      minTurns: options.minTurns,
      maxTurns: options.maxTurns,
      dedup,
    }).selectRunIds(this.queryExportRuns());

    if (candidateRunIds.length === 0) return [];

    const params: Array<number | string> = [JSON.stringify(candidateRunIds)];
    let sql = resultTurnsSql + " WHERE i.run_id IN (SELECT value FROM json_each(?))";
    if (profileFilter !== "all") {
      sql += " AND LOWER(COALESCE(json_extract(ru.config_json, '$.profile'), 'standard')) = ?";
      params.push(profileFilter);
    }
    if (options.minTurns !== undefined) {
      sql += " AND r.turn_count >= ?";
      params.push(options.minTurns);
    }
    if (options.maxTurns !== undefined) {
      sql += " AND r.turn_count <= ?";
      params.push(options.maxTurns);
    }
    sql += " ORDER BY i.run_id, q.id, t.turn_no";

    const rawRows = this.production
      ? readProductionTurns(this.db, candidateRunIds).filter(row => (profileFilter === "all" || profileFilter === row.source_profile)
        && row.turn_count >= (options.minTurns ?? 1)
        && row.turn_count <= (options.maxTurns ?? Infinity))
      : this.db.prepare(sql).all(...params) as unknown as RawResultTurnRow[];
    const groupedByResult = groupResults(rawRows);
    // Deduplicate per question_id using the same policy as exportMergedDataset
    const byQuestion = new Map<number, Array<{ runId: number; turns: RawResultTurnRow[] }>>();
    for (const turns of groupedByResult.values()) {
      const first = turns[0];
      const qid = Number(first.question_id);
      const entry = { runId: Number(first.run_id), turns };
      const list = byQuestion.get(qid);
      if (list) list.push(entry);
      else byQuestion.set(qid, [entry]);
    }

    const passed = options.passedAttempts;
    if (passed) {
      for (const [qid, versions] of byQuestion) {
        const matching = versions.filter(v => v.turns.some(row => passed.has(row.attempt_id)));
        // Keep one unmatched dialogue solely for skipped-turn accounting, never for duplicate conflicts.
        byQuestion.set(qid, matching.length ? matching : [dedup === "latest" ? versions.at(-1)! : versions[0]]);
      }
    }
    return selectVersions(byQuestion,dedup).selected.map(entry=>entry.turns);
  }

  private passedIds(runId?: number, combo?: string) {
    if (!this.hasTable("cot_traces")) return new Set<number>();
    const { sql, params } = this.passedFilter(runId, combo);
    const rows = this.db.prepare(`SELECT DISTINCT attempt_id FROM cot_traces WHERE ${sql}`).all(...params);
    return new Set(rows.map(r=>Number(r.attempt_id)));
  }

  queryCandidateTurns(options: CandidateTurnQueryOptions = {}): CandidateTurn[] {
    const selectedDialogues = this.selectedDialogues(options);
    const passedMap = options.onlyMissing ? this.passedIds(options.missingAgainstRunId, options.missingAgainstCombo) : undefined;
    const tierFilter = options.tiers && options.tiers.length > 0 ? new Set<ThinkTier>(options.tiers) : undefined;
    const allAttemptIds = selectedDialogues.flatMap((turns) => turns.map((row) => Number(row.attempt_id)));
    const toolStepsMap = readAttemptSteps(this.db, allAttemptIds);
    const candidates: CandidateTurn[] = [];

    for (const turns of selectedDialogues) {
      turns.sort((a, b) => Number(a.turn_no) - Number(b.turn_no));
      const history: HistoryTurnMessage[] = [];
      for (const row of turns) {
        const attemptId = Number(row.attempt_id);
        if (this.production && !this.readOnly) this.selected.set(attemptId, row);
        const answerCharCount = countContentChars(row.assistant_content);
        const lengthTier = inferThinkTier(answerCharCount);
        const toolSteps = toolStepsMap.get(attemptId);
        if ((!passedMap || !passedMap.has(attemptId)) && (!tierFilter || tierFilter.has(lengthTier))) {
          candidates.push({
            resultId: Number(row.result_id),
            sourceRunId: Number(row.run_id),
            sourceProfile: normalizeSourceProfile(row.source_profile),
            questionId: Number(row.question_id),
            materialId: Number(row.material_id),
            videoId: row.video_id,
            videoKey: extractVideoKey(row.video_id),
            turnCount: Number(row.turn_count),
            turnNo: Number(row.turn_no),
            attemptId,
            question: row.user_content,
            answer: row.assistant_content,
            answerCharCount,
            lengthTier,
            history: history.map((m) => ({ ...m })),
            ...(toolSteps && toolSteps.length > 0 ? { toolSteps } : {}),
          });
        }
        history.push({ role: "user", content: row.user_content });
        history.push({ role: "assistant", content: row.assistant_content });
      }
    }

    return candidates;
  }

  /** Fetches all traces of a CoT run enriched with original dialogue history, question, and golden answer. */
  queryRunTracesWithContext(cotRunId: number): TraceWithContext[] {
    if (!this.hasTable("cot_traces")) return [];
    const traces = this.db
      .prepare(
        `SELECT id, cot_run_id, attempt_id, result_id, turn_no, length_tier, status, decision,
                rewrite_count, reasoning, checks_json, raw_output, error, created_at, finished_at
         FROM cot_traces
         WHERE cot_run_id = ?
         ORDER BY id`,
      )
      .all(cotRunId) as unknown as CotTraceRecord[];

    if (traces.length === 0) return [];

    const resultIds = [...new Set(traces.map((t) => Number(t.result_id)))];
    const turnRows = this.production ? readProductionTurns(this.db) : this.db
      .prepare(resultTurnsSql + " WHERE r.id IN (SELECT value FROM json_each(?)) ORDER BY r.id, t.turn_no")
      .all(JSON.stringify(resultIds)) as unknown as RawResultTurnRow[];
    const turnsByResult = groupResults(turnRows);
    const toolStepsMap = readAttemptSteps(this.db, traces.map((t) => Number(t.attempt_id)));

    const output: TraceWithContext[] = [];
    for (const trace of traces) {
      const dialogue = turnsByResult.get(Number(trace.result_id)) ?? [];
      const history: HistoryTurnMessage[] = [];
      let currentRow: RawResultTurnRow | undefined;
      for (const row of dialogue) {
        if (Number(row.turn_no) < Number(trace.turn_no)) {
          history.push({ role: "user", content: row.user_content });
          history.push({ role: "assistant", content: row.assistant_content });
        } else if (Number(row.turn_no) === Number(trace.turn_no)) {
          currentRow = row;
          break;
        }
      }
      if (!currentRow) continue;
      const toolSteps = toolStepsMap.get(Number(trace.attempt_id));
      output.push({
        trace,
        sourceRunId: Number(currentRow.run_id),
        sourceProfile: normalizeSourceProfile(currentRow.source_profile),
        questionId: Number(currentRow.question_id),
        materialId: Number(currentRow.material_id),
        videoId: currentRow.video_id,
        videoKey: extractVideoKey(currentRow.video_id),
        turnCount: Number(currentRow.turn_count),
        question: currentRow.user_content,
        answer: currentRow.assistant_content,
        history,
        ...(toolSteps && toolSteps.length > 0 ? { toolSteps } : {}),
      });
    }

    return output;
  }

  getStatusSummary(options: CandidateTurnQueryOptions = {}): CotStatusSummary {
    const dialogues = this.selectedDialogues(options);
    const passedMap = this.passedIds();
    let candidateTurns = 0;
    const byTier: Record<ThinkTier, number> = { short: 0, medium: 0, long: 0 };
    const byTurnNo: Record<number, number> = {};
    const byProfile = Object.fromEntries(
      SOURCE_PROFILES.map((p) => [p, { results: 0, turns: 0, missingTurns: 0 }]),
    ) as Record<SourceProfile, ProfileStatusCount>;
    const profileResultIds = Object.fromEntries(
      SOURCE_PROFILES.map((p) => [p, new Set<number>()]),
    ) as Record<SourceProfile, Set<number>>;
    const resultIds = new Set<number>();
    let missingTurns = 0;

    for (const turns of dialogues) for (const row of turns) {
      const tier = inferThinkTier(countContentChars(row.assistant_content));
      if (options.tiers?.length && !options.tiers.includes(tier)) continue;
      const profile = normalizeSourceProfile(row.source_profile);
      candidateTurns++;
      resultIds.add(row.result_id);
      profileResultIds[profile].add(row.result_id);
      byProfile[profile].turns++;
      byTier[tier]++;
      byTurnNo[row.turn_no] = (byTurnNo[row.turn_no] ?? 0) + 1;
      if (!passedMap.has(row.attempt_id)) {
        missingTurns++;
        byProfile[profile].missingTurns++;
      }
    }
    for (const p of SOURCE_PROFILES) {
      byProfile[p].results = profileResultIds[p].size;
    }

    const cotRuns = this.hasTable("cot_runs") ? this.db.prepare(`
      SELECT r.id, r.status, r.writer_model AS writerModel, r.judge_model AS judgeModel,
             r.started_at AS startedAt, r.finished_at AS finishedAt, COUNT(t.id) AS total,
             SUM(CASE WHEN t.status='completed' AND t.decision='pass' THEN 1 ELSE 0 END) AS passed,
             SUM(CASE WHEN t.status='completed' AND t.decision='drop' THEN 1 ELSE 0 END) AS dropped,
             SUM(CASE WHEN t.status IN ('error','interrupted') THEN 1 ELSE 0 END) AS errored
      FROM cot_runs r LEFT JOIN cot_traces t ON t.cot_run_id=r.id GROUP BY r.id ORDER BY r.id
    `).all().map(row=>({...row})) as CotStatusSummary["cotRuns"] : [];

    return {
      candidateResults: resultIds.size,
      candidateTurns,
      missingTurns,
      byProfile,
      byTier,
      byTurnNo,
      cotRuns,
    };
  }
}
