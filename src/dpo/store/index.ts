import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SftProfile } from "../../shared/types.js";
import { nowIso } from "../../shared/utils.js";
import type { DpoSampleRuleResult } from "../rules.js";
import { DPO_SCHEMA_SQL, DPO_SCHEMA_VERSION } from "./schema-sql.js";

// Older judges could accept a decisive winner with a tie margin.
const contradictoryAcceptance = `decision = 'accept' AND (
  json_extract(raw_json, '$.forward.margin') IS 'tie' OR
  json_extract(raw_json, '$.reverse.margin') IS 'tie'
)`;

export type DpoRunStatus = "running" | "completed" | "interrupted" | "error";

// Legacy pairs have no policy snapshot. They are reusable only until a threshold change.
const mismatchedPolicy = `CASE WHEN json_type(p.raw_json, '$.policy') IS NULL
  THEN COALESCE(json_extract(r.config_json, '$.requirePairPolicy'), 0)
  ELSE json_extract(p.raw_json, '$.policy.minScoreGap') IS NOT json_extract(r.config_json, '$.minScoreGap')
    OR json_extract(p.raw_json, '$.policy.allowSlightWin') IS NOT json_extract(r.config_json, '$.allowSlightWin')
  END`;
export type DpoSampleStatus = "ok" | "broken" | "error";
export type DpoPairWinner = "A" | "B" | "tie";
export type DpoPairMargin = "clear_win" | "slight_win" | "tie" | "inconsistent" | "skipped";
export type DpoPairDecision = "accept" | "reject";

export interface DpoHistoryTurn {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface DpoPromptInput {
  readonly sourceAttemptId: number;
  readonly sourceResultId: number;
  readonly sourceRunId: number;
  readonly sourceProfile: SftProfile | "production" | "direct";
  readonly videoId: string;
  readonly videoKey: string;
  readonly turnNo: number;
  readonly turnCount: number;
  readonly history: readonly DpoHistoryTurn[];
  readonly question: string;
  readonly materialExcerpt: string;
  readonly goldAnswer: string;
}

export interface DpoPromptRecord {
  readonly id: number;
  readonly sourceAttemptId: number;
  readonly sourceResultId: number;
  readonly sourceRunId: number;
  readonly sourceProfile: SftProfile | "production" | "direct";
  readonly videoId: string;
  readonly videoKey: string;
  readonly turnNo: number;
  readonly turnCount: number;
  readonly history: DpoHistoryTurn[];
  readonly question: string;
  readonly materialExcerpt: string;
  readonly goldAnswer: string;
  readonly createdAt: string;
}

export interface DpoSampleRunRecord {
  readonly id: number;
  readonly candidateName: string;
  readonly modelId: string;
  readonly endpoint: string;
  readonly systemPrompt: string | null;
  readonly temperature: number;
  readonly topP: number | null;
  readonly maxTokens: number;
  readonly samplesPerPrompt: number;
  readonly status: DpoRunStatus;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly error: string | null;
}

export interface DpoSampleRecord {
  readonly id: number;
  readonly sampleRunId: number;
  readonly promptId: number;
  readonly sampleIndex: number;
  readonly status: DpoSampleStatus;
  readonly rawText: string;
  readonly inlineText: string;
  readonly thinkingText: string | null;
  readonly answerText: string;
  readonly rules: DpoSampleRuleResult;
  readonly error: string | null;
  readonly createdAt: string;
}

export type JudgeSample = Pick<DpoSampleRecord, "id" | "promptId" | "status" | "answerText" | "rules">;

export interface DpoJudgeRunRecord {
  readonly id: number;
  readonly sampleRunId: number;
  readonly judgeModel: string;
  readonly configJson: string;
  readonly promptsJson: string;
  readonly skillsJson: string;
  readonly status: DpoRunStatus;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly error: string | null;
}

export interface DpoScreeningRecord {
  readonly id: number;
  readonly judgeRunId: number;
  readonly sampleId: number;
  readonly promptId: number;
  readonly hedging: boolean;
  readonly aiTone: 0 | 1 | 2;
  readonly stanceOk: boolean;
  readonly hallucinated: boolean;
  readonly score: number;
  readonly eligibleChosen: boolean;
  readonly reason: string;
  readonly rawOutput: string | null;
  readonly createdAt: string;
}

export interface DpoPairRecord {
  readonly id: number;
  readonly judgeRunId: number;
  readonly promptId: number;
  readonly chosenSampleId: number | null;
  readonly rejectedSampleId: number | null;
  readonly forwardWinner: DpoPairWinner | null;
  readonly reverseWinner: DpoPairWinner | null;
  readonly consistent: boolean;
  readonly margin: DpoPairMargin;
  readonly decision: DpoPairDecision;
  readonly reason: string;
  readonly rawJson: string;
  readonly createdAt: string;
}

export interface DpoAcceptedPairBundle {
  readonly pair: DpoPairRecord;
  readonly prompt: DpoPromptRecord;
  readonly chosen: DpoSampleRecord;
  readonly rejected: DpoSampleRecord;
  readonly chosenScreen?: DpoScreeningRecord;
  readonly rejectedScreen?: DpoScreeningRecord;
}

export interface DpoStatusSummary {
  readonly schemaVersion: string | null;
  readonly totalPrompts: number;
  readonly totalVideos: number;
  readonly byProfile: Record<string, number>;
  readonly byQuestionType?: {
    types: string; questions: number; ready: number; dropped: number; compared: number; accepted: number;
  }[];
  readonly sampleRuns: Array<{
    readonly id: number;
    readonly candidateName: string;
    readonly modelId: string;
    readonly status: DpoRunStatus;
    readonly samplesPerPrompt: number;
    readonly totalSamples: number;
    readonly okSamples: number;
    readonly brokenSamples: number;
    readonly errorSamples: number;
    readonly sampledPrompts: number;
  }>;
  readonly judgeRuns: Array<{
    readonly id: number;
    readonly sampleRunId: number;
    readonly judgeModel: string;
    readonly status: DpoRunStatus;
    readonly screenedSamples: number;
    readonly totalPairs: number;
    readonly acceptedPairs: number;
    readonly rejectedPairs: number;
  }>;
}

function mapPromptRow(row: Record<string, unknown>): DpoPromptRecord {
  return {
    id: Number(row.id),
    sourceAttemptId: Number(row.source_attempt_id),
    sourceResultId: Number(row.source_result_id),
    sourceRunId: Number(row.source_run_id),
    sourceProfile: String(row.source_profile) as DpoPromptInput["sourceProfile"],
    videoId: String(row.video_id),
    videoKey: String(row.video_key),
    turnNo: Number(row.turn_no),
    turnCount: Number(row.turn_count),
    history: JSON.parse(String(row.history_json)) as DpoHistoryTurn[],
    question: String(row.question),
    materialExcerpt: String(row.material_excerpt ?? ""),
    goldAnswer: String(row.gold_answer ?? ""),
    createdAt: String(row.created_at),
  };
}

function mapSampleRow(row: Record<string, unknown>): DpoSampleRecord {
  return {
    id: Number(row.id),
    sampleRunId: Number(row.sample_run_id),
    promptId: Number(row.prompt_id),
    sampleIndex: Number(row.sample_index),
    status: String(row.status) as DpoSampleStatus,
    rawText: String(row.raw_text ?? ""),
    inlineText: String(row.inline_text ?? ""),
    thinkingText: row.thinking_text === null || row.thinking_text === undefined ? null : String(row.thinking_text),
    answerText: String(row.answer_text ?? ""),
    rules: JSON.parse(String(row.rule_json)) as DpoSampleRuleResult,
    error: row.error === null || row.error === undefined ? null : String(row.error),
    createdAt: String(row.created_at),
  };
}

function mapScreeningRow(row: Record<string, unknown>): DpoScreeningRecord {
  return {
    id: Number(row.id),
    judgeRunId: Number(row.judge_run_id),
    sampleId: Number(row.sample_id),
    promptId: Number(row.prompt_id),
    hedging: Number(row.hedging) === 1,
    aiTone: Number(row.ai_tone) as 0 | 1 | 2,
    stanceOk: Number(row.stance_ok) === 1,
    hallucinated: Number(row.hallucinated) === 1,
    score: Number(row.score),
    eligibleChosen: Number(row.eligible_chosen) === 1,
    reason: String(row.reason ?? ""),
    rawOutput: row.raw_output === null || row.raw_output === undefined ? null : String(row.raw_output),
    createdAt: String(row.created_at),
  };
}

function mapPairRow(row: Record<string, unknown>): DpoPairRecord {
  return {
    id: Number(row.id),
    judgeRunId: Number(row.judge_run_id),
    promptId: Number(row.prompt_id),
    chosenSampleId: row.chosen_sample_id === null || row.chosen_sample_id === undefined ? null : Number(row.chosen_sample_id),
    rejectedSampleId: row.rejected_sample_id === null || row.rejected_sample_id === undefined ? null : Number(row.rejected_sample_id),
    forwardWinner: row.forward_winner === null || row.forward_winner === undefined ? null : (String(row.forward_winner) as DpoPairWinner),
    reverseWinner: row.reverse_winner === null || row.reverse_winner === undefined ? null : (String(row.reverse_winner) as DpoPairWinner),
    consistent: Number(row.consistent) === 1,
    margin: String(row.margin) as DpoPairMargin,
    decision: String(row.decision) as DpoPairDecision,
    reason: String(row.reason ?? ""),
    rawJson: String(row.raw_json ?? "{}"),
    createdAt: String(row.created_at),
  };
}

export class DpoStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(readonly dbPath: string, {readOnly = false} = {}) {
    if (!readOnly && dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath, {readOnly});
    try {
      this.db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
      if (readOnly) return;
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec(DPO_SCHEMA_SQL);
      this.db.prepare("INSERT OR IGNORE INTO dpo_meta (key, value) VALUES ('schema_version', ?)").run(DPO_SCHEMA_VERSION);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  checkIntegrity(): { ok: boolean; integrityCheck: string[]; foreignKeyViolations: number } {
    const icRows = this.db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check?: string }>;
    const messages = icRows.map((r) => String(r.integrity_check ?? ""));
    const fkRows = this.db.prepare("PRAGMA foreign_key_check").all();
    const ok = messages.length === 1 && messages[0] === "ok" && fkRows.length === 0;
    return { ok, integrityCheck: messages, foreignKeyViolations: fkRows.length };
  }

  insertPrompts(prompts: readonly DpoPromptInput[]): { inserted: number; skipped: number } {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO dpo_prompts (
        source_attempt_id, source_result_id, source_run_id, source_profile,
        video_id, video_key, turn_no, turn_count, history_json,
        question, material_excerpt, gold_answer, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const ts = nowIso();
    let inserted = 0;
    let skipped = 0;
    this.db.exec("BEGIN");
    try {
      for (const p of prompts) {
        const res = stmt.run(
          p.sourceAttemptId,
          p.sourceResultId,
          p.sourceRunId,
          p.sourceProfile,
          p.videoId,
          p.videoKey,
          p.turnNo,
          p.turnCount,
          JSON.stringify(p.history),
          p.question,
          p.materialExcerpt,
          p.goldAnswer,
          ts,
        );
        if (Number(res.changes) > 0) inserted++;
        else skipped++;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return { inserted, skipped };
  }

  design(key: string, source: string, materialHash: string, recipe: string) {
    this.db.prepare(`INSERT INTO dpo_designs(job_key,source,material_hash,recipe_json)
      VALUES(?,?,?,?) ON CONFLICT(job_key) DO NOTHING`).run(key, source, materialHash, recipe);
    return this.db.prepare("SELECT * FROM dpo_designs WHERE job_key=?").get(key) as {
      id: number; draft_json: string | null; opening: string | null; followup_json: string | null;
    };
  }

  saveDesignStep(id: number, step: "draft_json" | "opening" | "followup_json", value: string) {
    // Concurrent workers may have already finished this step. Always use the saved winner.
    const row = this.db.prepare(`UPDATE dpo_designs SET ${step}=COALESCE(${step}, ?)
      WHERE id=? RETURNING ${step} AS value`).get(value, id);
    return String(row!.value);
  }

  insertDirectPrompt(designId: number, prompt: Omit<DpoPromptInput,
      "sourceAttemptId" | "sourceRunId" | "sourceResultId" | "sourceProfile">) {
    // Existing SFT IDs are positive row IDs or negative 52-bit hashes.
    // Keep native designs disjoint without rewriting existing SFT workspaces.
    const attempt = -(2 ** 52 + designId);
    if (!Number.isSafeInteger(attempt)) throw Error("DPO 题目编号越界");
    this.insertPrompts([{ ...prompt, sourceProfile: "direct", sourceAttemptId: attempt,
      sourceRunId: designId, sourceResultId: designId }]);
    const row = this.db.prepare("SELECT * FROM dpo_prompts WHERE source_attempt_id=?").get(attempt);
    if (!row || row.source_profile !== "direct" || row.source_run_id !== designId)
      throw Error("DPO 自主题目编号冲突");
    return mapPromptRow(row);
  }

  questionCheck(id: number, version: string) {
    return this.db.prepare("SELECT decision,reason FROM dpo_question_checks WHERE prompt_id=? AND version=?")
      .get(id, version) as { decision: "pass" | "drop"; reason: string } | undefined;
  }

  saveQuestionCheck(id: number, version: string, decision: "pass" | "drop", reason: string) {
    this.db.prepare(`INSERT INTO dpo_question_checks(prompt_id,version,decision,reason)
        VALUES(?,?,?,?) ON CONFLICT(prompt_id,version) DO NOTHING`).run(id, version, decision, reason);
  }

  listPrompts(options: { profile?: string; limit?: number } = {}): DpoPromptRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options.profile && options.profile !== "all") {
      clauses.push("source_profile = ?");
      params.push(options.profile);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql = options.limit !== undefined ? "LIMIT ?" : "";
    if (options.limit !== undefined) params.push(options.limit);
    const rows = this.db
      .prepare(`SELECT * FROM dpo_prompts ${where} ORDER BY id ASC ${limitSql}`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(mapPromptRow);
  }

  getPromptById(id: number): DpoPromptRecord | null {
    const row = this.db.prepare("SELECT * FROM dpo_prompts WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? mapPromptRow(row) : null;
  }

  createSampleRun(input: {
    candidateName: string;
    modelId: string;
    endpoint: string;
    systemPrompt?: string | null;
    temperature: number;
    topP?: number | null;
    maxTokens: number;
    samplesPerPrompt: number;
  }): number {
    const res = this.db
      .prepare(`
        INSERT INTO dpo_sample_runs (
          candidate_name, model_id, endpoint, system_prompt,
          temperature, top_p, max_tokens, samples_per_prompt,
          status, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)
      `)
      .run(
        input.candidateName,
        input.modelId,
        input.endpoint,
        input.systemPrompt ?? null,
        input.temperature,
        input.topP ?? null,
        input.maxTokens,
        input.samplesPerPrompt,
        nowIso(),
      );
    return Number(res.lastInsertRowid);
  }

  resumeSampleRun(runId: number): void {
    this.db.prepare("UPDATE dpo_sample_runs SET status = 'running', finished_at = NULL, error = NULL WHERE id = ?")
      .run(runId);
  }

  finishSampleRun(runId: number, status: Exclude<DpoRunStatus, "running">, error?: string | null): void {
    this.db
      .prepare("UPDATE dpo_sample_runs SET status = ?, finished_at = ?, error = ? WHERE id = ?")
      .run(status, nowIso(), error ?? null, runId);
  }

  getSampleRun(runId: number): DpoSampleRunRecord | null {
    const row = this.db.prepare("SELECT * FROM dpo_sample_runs WHERE id = ?").get(runId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: Number(row.id),
      candidateName: String(row.candidate_name),
      modelId: String(row.model_id),
      endpoint: String(row.endpoint),
      systemPrompt: row.system_prompt === null || row.system_prompt === undefined ? null : String(row.system_prompt),
      temperature: Number(row.temperature),
      topP: row.top_p === null || row.top_p === undefined ? null : Number(row.top_p),
      maxTokens: Number(row.max_tokens),
      samplesPerPrompt: Number(row.samples_per_prompt),
      status: String(row.status) as DpoRunStatus,
      startedAt: String(row.started_at),
      finishedAt: row.finished_at === null || row.finished_at === undefined ? null : String(row.finished_at),
      error: row.error === null || row.error === undefined ? null : String(row.error),
    };
  }

  getLatestSampleRun(): DpoSampleRunRecord | null {
    const row = this.db.prepare("SELECT id FROM dpo_sample_runs ORDER BY id DESC LIMIT 1").get() as { id?: number } | undefined;
    return row?.id !== undefined ? this.getSampleRun(Number(row.id)) : null;
  }

  upsertSample(input: {
    sampleRunId: number;
    promptId: number;
    sampleIndex: number;
    status: DpoSampleStatus;
    rawText: string;
    inlineText: string;
    thinkingText: string | null;
    answerText: string;
    rules: DpoSampleRuleResult;
    error?: string | null;
  }): number {
    const res = this.db
      .prepare(`
        INSERT INTO dpo_samples (
          sample_run_id, prompt_id, sample_index, status,
          raw_text, inline_text, thinking_text, answer_text,
          rule_json, error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(sample_run_id, prompt_id, sample_index) DO UPDATE SET
          status = excluded.status,
          raw_text = excluded.raw_text,
          inline_text = excluded.inline_text,
          thinking_text = excluded.thinking_text,
          answer_text = excluded.answer_text,
          rule_json = excluded.rule_json,
          error = excluded.error,
          created_at = excluded.created_at
        RETURNING id
      `)
      .get(
        input.sampleRunId,
        input.promptId,
        input.sampleIndex,
        input.status,
        input.rawText,
        input.inlineText,
        input.thinkingText,
        input.answerText,
        JSON.stringify(input.rules),
        input.error ?? null,
        nowIso(),
      );
    return Number(res!.id);
  }

  completedSampleKeys(sampleRunId: number): Set<string> {
    const keys = new Set<string>();
    const rows = this.db.prepare(`
      SELECT prompt_id, sample_index FROM dpo_samples
      WHERE sample_run_id = ? AND status IN ('ok', 'broken')
    `).iterate(sampleRunId);
    for (const row of rows) keys.add(`${row.prompt_id}:${row.sample_index}`);
    return keys;
  }

  // Keep raw responses and private reasoning outside the judge workflow.
  listJudgeSamples(sampleRunId: number): JudgeSample[] {
    return this.db.prepare(`
      SELECT id, prompt_id, status, answer_text, rule_json FROM dpo_samples
      WHERE sample_run_id = ? ORDER BY prompt_id, sample_index
    `).all(sampleRunId).map(row => ({
      id: Number(row.id),
      promptId: Number(row.prompt_id),
      status: String(row.status) as DpoSampleStatus,
      answerText: String(row.answer_text ?? ""),
      rules: JSON.parse(String(row.rule_json)) as DpoSampleRuleResult,
    }));
  }

  listSamplesForRun(sampleRunId: number, promptId?: number): DpoSampleRecord[] {
    const rows =
      promptId !== undefined
        ? (this.db
            .prepare("SELECT * FROM dpo_samples WHERE sample_run_id = ? AND prompt_id = ? ORDER BY sample_index ASC")
            .all(sampleRunId, promptId) as Array<Record<string, unknown>>)
        : (this.db
            .prepare("SELECT * FROM dpo_samples WHERE sample_run_id = ? ORDER BY prompt_id ASC, sample_index ASC")
            .all(sampleRunId) as Array<Record<string, unknown>>);
    return rows.map(mapSampleRow);
  }

  createJudgeRun(input: {
    sampleRunId: number;
    judgeModel: string;
    config: Record<string, unknown>;
    prompts: Record<string, unknown>;
    skills: readonly unknown[];
  }): number {
    const res = this.db
      .prepare(`
        INSERT INTO dpo_judge_runs (
          sample_run_id, judge_model, config_json, prompts_json, skills_json, status, started_at
        ) VALUES (?, ?, ?, ?, ?, 'running', ?)
      `)
      .run(
        input.sampleRunId,
        input.judgeModel,
        JSON.stringify(input.config),
        JSON.stringify(input.prompts),
        JSON.stringify(input.skills),
        nowIso(),
      );
    return Number(res.lastInsertRowid);
  }

  resumeJudgeRun(runId: number, config: Record<string, unknown>): void {
    this.db.prepare("UPDATE dpo_judge_runs SET config_json = ?, status = 'running', finished_at = NULL, error = NULL WHERE id = ?")
      .run(JSON.stringify(config), runId);
  }

  finishJudgeRun(runId: number, status: Exclude<DpoRunStatus, "running">, error?: string | null): void {
    this.db
      .prepare("UPDATE dpo_judge_runs SET status = ?, finished_at = ?, error = ? WHERE id = ?")
      .run(status, nowIso(), error ?? null, runId);
  }

  getJudgeRun(runId: number): DpoJudgeRunRecord | null {
    const row = this.db.prepare("SELECT * FROM dpo_judge_runs WHERE id = ?").get(runId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: Number(row.id),
      sampleRunId: Number(row.sample_run_id),
      judgeModel: String(row.judge_model),
      configJson: String(row.config_json),
      promptsJson: String(row.prompts_json),
      skillsJson: String(row.skills_json),
      status: String(row.status) as DpoRunStatus,
      startedAt: String(row.started_at),
      finishedAt: row.finished_at === null || row.finished_at === undefined ? null : String(row.finished_at),
      error: row.error === null || row.error === undefined ? null : String(row.error),
    };
  }

  getLatestJudgeRun(): DpoJudgeRunRecord | null {
    const row = this.db.prepare("SELECT id FROM dpo_judge_runs ORDER BY id DESC LIMIT 1").get() as { id?: number } | undefined;
    return row?.id !== undefined ? this.getJudgeRun(Number(row.id)) : null;
  }

  upsertScreening(input: {
    judgeRunId: number;
    sampleId: number;
    promptId: number;
    hedging: boolean;
    aiTone: 0 | 1 | 2;
    stanceOk: boolean;
    hallucinated: boolean;
    score: number;
    eligibleChosen: boolean;
    reason: string;
    rawOutput?: string | null;
  }): void {
    this.db
      .prepare(`
        INSERT INTO dpo_screenings (
          judge_run_id, sample_id, prompt_id, hedging, ai_tone,
          stance_ok, hallucinated, score, eligible_chosen, reason, raw_output, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(judge_run_id, sample_id) DO UPDATE SET
          hedging = excluded.hedging,
          ai_tone = excluded.ai_tone,
          stance_ok = excluded.stance_ok,
          hallucinated = excluded.hallucinated,
          score = excluded.score,
          eligible_chosen = excluded.eligible_chosen,
          reason = excluded.reason,
          raw_output = excluded.raw_output,
          created_at = excluded.created_at
      `)
      .run(
        input.judgeRunId,
        input.sampleId,
        input.promptId,
        input.hedging ? 1 : 0,
        input.aiTone,
        input.stanceOk ? 1 : 0,
        input.hallucinated ? 1 : 0,
        input.score,
        input.eligibleChosen ? 1 : 0,
        input.reason,
        input.rawOutput ?? null,
        nowIso(),
      );
  }

  listScreeningsForRun(judgeRunId: number): DpoScreeningRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM dpo_screenings WHERE judge_run_id = ? ORDER BY prompt_id ASC, sample_id ASC")
      .all(judgeRunId) as Array<Record<string, unknown>>;
    return rows.map(mapScreeningRow);
  }

  completedPairs(judgeRunId: number) {
    const rows = this.db.prepare(`
      SELECT prompt_id, decision, json_extract(raw_json, '$.inputHash') AS hash
      FROM dpo_pairs p JOIN dpo_judge_runs r ON r.id=p.judge_run_id
      WHERE judge_run_id=? AND forward_winner IS NOT NULL AND reverse_winner IS NOT NULL
        AND NOT (${mismatchedPolicy})
        AND NOT (${contradictoryAcceptance})
    `).all(judgeRunId);
    return new Map(rows.map(row => [Number(row.prompt_id), {hash:row.hash, decision:row.decision}]));
  }

  upsertPair(input: {
    judgeRunId: number;
    promptId: number;
    chosenSampleId: number | null;
    rejectedSampleId: number | null;
    forwardWinner: DpoPairWinner | null;
    reverseWinner: DpoPairWinner | null;
    consistent: boolean;
    margin: DpoPairMargin;
    decision: DpoPairDecision;
    reason: string;
    rawJson: string;
  }): void {
    this.db
      .prepare(`
        INSERT INTO dpo_pairs (
          judge_run_id, prompt_id, chosen_sample_id, rejected_sample_id,
          forward_winner, reverse_winner, consistent, margin, decision, reason, raw_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(judge_run_id, prompt_id) DO UPDATE SET
          chosen_sample_id = excluded.chosen_sample_id,
          rejected_sample_id = excluded.rejected_sample_id,
          forward_winner = excluded.forward_winner,
          reverse_winner = excluded.reverse_winner,
          consistent = excluded.consistent,
          margin = excluded.margin,
          decision = excluded.decision,
          reason = excluded.reason,
          raw_json = excluded.raw_json,
          created_at = excluded.created_at
      `)
      .run(
        input.judgeRunId,
        input.promptId,
        input.chosenSampleId,
        input.rejectedSampleId,
        input.forwardWinner,
        input.reverseWinner,
        input.consistent ? 1 : 0,
        input.margin,
        input.decision,
        input.reason,
        input.rawJson,
        nowIso(),
      );
  }

  listAcceptedPairBundles(judgeRunId: number, options: { profile?: string; limit?: number } = {}): DpoAcceptedPairBundle[] {
    // Keep policy validation, both votes and all related records on one WAL snapshot.
    this.db.exec("SAVEPOINT read_pairs");
    try {
      return this.readAcceptedPairBundles(judgeRunId, options);
    } finally {
      this.db.exec("RELEASE read_pairs");
    }
  }

  private readAcceptedPairBundles(judgeRunId: number, options: { profile?: string; limit?: number }): DpoAcceptedPairBundle[] {
    if (this.db.prepare(`
      SELECT 1 FROM dpo_pairs p JOIN dpo_judge_runs r ON r.id=p.judge_run_id
      WHERE p.judge_run_id=? AND (${mismatchedPolicy}) LIMIT 1
    `).get(judgeRunId)) {
      throw new Error(`裁决与批次阈值不一致，请先完成 --judge-run ${judgeRunId} 的重判 [pair_policy_mismatch]`);
    }
    if (this.db.prepare(`SELECT 1 FROM dpo_pairs WHERE judge_run_id = ? AND ${contradictoryAcceptance} LIMIT 1`).get(judgeRunId)) {
      throw new Error(`Contradictory margin in judge_run_id=${judgeRunId}. Re-judge before exporting.`);
    }
    const clauses = ["p.judge_run_id = ?", "p.decision = 'accept'", "p.chosen_sample_id IS NOT NULL", "p.rejected_sample_id IS NOT NULL"];
    const params: Array<string | number> = [judgeRunId];
    if (options.profile && options.profile !== "all") {
      clauses.push("pr.source_profile = ?");
      params.push(options.profile);
    }
    const limitSql = options.limit !== undefined ? "LIMIT ?" : "";
    if (options.limit !== undefined) params.push(options.limit);

    const pairRows = this.db
      .prepare(`
        SELECT p.*
        FROM dpo_pairs p
        JOIN dpo_prompts pr ON pr.id = p.prompt_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY p.id ASC
        ${limitSql}
      `)
      .all(...params) as Array<Record<string, unknown>>;

    const pairs = pairRows.map(mapPairRow);
    const ids = pairs.flatMap(pair => [pair.chosenSampleId!, pair.rejectedSampleId!]);
    const byId = (table: "dpo_prompts" | "dpo_samples", keys:number[]) => {
      const rows = this.db.prepare(`SELECT * FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(keys));
      return new Map(rows.map(row => [Number(row.id), row]));
    };
    const prompts = byId("dpo_prompts", pairs.map(p=>p.promptId));
    const samples = byId("dpo_samples", ids);
    const screenings = this.db.prepare(`
      SELECT * FROM dpo_screenings WHERE judge_run_id=? AND sample_id IN (SELECT value FROM json_each(?))
    `).all(judgeRunId, JSON.stringify(ids));
    const screens = new Map(screenings.map(row => [Number(row.sample_id),mapScreeningRow(row)]));
    return pairs.flatMap(pair => {
      const prompt = prompts.get(pair.promptId);
      const a = samples.get(pair.chosenSampleId!);
      const b = samples.get(pair.rejectedSampleId!);
      if (!prompt || !a || !b) return [];
      return [{pair,prompt:mapPromptRow(prompt),chosen:mapSampleRow(a),rejected:mapSampleRow(b),
        chosenScreen:screens.get(pair.chosenSampleId!),rejectedScreen:screens.get(pair.rejectedSampleId!)}];
    });
  }

  getStatusSummary(): DpoStatusSummary {
    const metaRow = this.db.prepare("SELECT value FROM dpo_meta WHERE key = 'schema_version'").get() as { value?: string } | undefined;
    const promptStats = this.db
      .prepare("SELECT COUNT(*) AS cnt, COUNT(DISTINCT video_key) AS videos FROM dpo_prompts")
      .get() as { cnt?: number; videos?: number };
    const profileRows = this.db
      .prepare("SELECT source_profile, COUNT(*) AS cnt FROM dpo_prompts GROUP BY source_profile ORDER BY source_profile ASC")
      .all() as Array<{ source_profile: string; cnt: number }>;
    const byProfile: Record<string, number> = {};
    for (const row of profileRows) byProfile[row.source_profile] = Number(row.cnt);

    // All questions with the latest check, and comparisons from the latest judge run only.
    // Status must remain read-only on older workspaces that have no question tables.
    const hasChecks = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dpo_question_checks'").get();
    const byQuestionType = hasChecks ? this.db.prepare(`
      SELECT COALESCE(json_extract(d.recipe_json,'$.types'),'sft') AS types,
        count(*) AS questions, count(*) FILTER (WHERE c.decision='pass') AS ready,
        count(*) FILTER (WHERE c.decision='drop') AS dropped,
        count(*) FILTER (WHERE a.margin!='skipped') AS compared,
        count(*) FILTER (WHERE a.decision='accept') AS accepted
      FROM dpo_prompts p
      LEFT JOIN dpo_designs d ON p.source_profile='direct' AND d.id=p.source_run_id
      LEFT JOIN dpo_question_checks c ON c.rowid=(
        SELECT max(rowid) FROM dpo_question_checks WHERE prompt_id=p.id)
      LEFT JOIN dpo_pairs a ON a.prompt_id=p.id AND a.judge_run_id=(SELECT max(id) FROM dpo_judge_runs)
      GROUP BY types ORDER BY types`).all() as DpoStatusSummary["byQuestionType"] : undefined;

    const sampleRunRows = this.db
      .prepare(`
        SELECT r.id, r.candidate_name, r.model_id, r.status, r.samples_per_prompt,
               COUNT(s.id) AS total_samples,
               SUM(CASE WHEN s.status = 'ok' THEN 1 ELSE 0 END) AS ok_samples,
               SUM(CASE WHEN s.status = 'broken' THEN 1 ELSE 0 END) AS broken_samples,
               SUM(CASE WHEN s.status = 'error' THEN 1 ELSE 0 END) AS error_samples,
               COUNT(DISTINCT s.prompt_id) AS sampled_prompts
        FROM dpo_sample_runs r
        LEFT JOIN dpo_samples s ON s.sample_run_id = r.id
        GROUP BY r.id
        ORDER BY r.id DESC
      `)
      .all() as Array<Record<string, unknown>>;

    const judgeRunRows = this.db
      .prepare(`
        SELECT r.id, r.sample_run_id, r.judge_model, r.status,
               (SELECT COUNT(*) FROM dpo_screenings sc WHERE sc.judge_run_id = r.id) AS screened_samples,
               (SELECT COUNT(*) FROM dpo_pairs p WHERE p.judge_run_id = r.id) AS total_pairs,
               (SELECT COUNT(*) FROM dpo_pairs p WHERE p.judge_run_id = r.id AND p.decision = 'accept') AS accepted_pairs,
               (SELECT COUNT(*) FROM dpo_pairs p WHERE p.judge_run_id = r.id AND p.decision = 'reject') AS rejected_pairs
        FROM dpo_judge_runs r
        ORDER BY r.id DESC
      `)
      .all() as Array<Record<string, unknown>>;

    return {
      schemaVersion: metaRow?.value ?? null,
      totalPrompts: Number(promptStats.cnt ?? 0),
      totalVideos: Number(promptStats.videos ?? 0),
      byProfile,
      byQuestionType,
      sampleRuns: sampleRunRows.map((r) => ({
        id: Number(r.id),
        candidateName: String(r.candidate_name),
        modelId: String(r.model_id),
        status: String(r.status) as DpoRunStatus,
        samplesPerPrompt: Number(r.samples_per_prompt),
        totalSamples: Number(r.total_samples ?? 0),
        okSamples: Number(r.ok_samples ?? 0),
        brokenSamples: Number(r.broken_samples ?? 0),
        errorSamples: Number(r.error_samples ?? 0),
        sampledPrompts: Number(r.sampled_prompts ?? 0),
      })),
      judgeRuns: judgeRunRows.map((r) => ({
        id: Number(r.id),
        sampleRunId: Number(r.sample_run_id),
        judgeModel: String(r.judge_model),
        status: String(r.status) as DpoRunStatus,
        screenedSamples: Number(r.screened_samples ?? 0),
        totalPairs: Number(r.total_pairs ?? 0),
        acceptedPairs: Number(r.accepted_pairs ?? 0),
        rejectedPairs: Number(r.rejected_pairs ?? 0),
      })),
    };
  }
}
