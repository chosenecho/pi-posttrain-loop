import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { validateMaxTurns } from "../../shared/schema.js";
import { TaskSession, ensureRunOwnerColumn } from "../../shared/task-store.js";
import type { Review, ToolStep, ToolAttempt } from "../../shared/types.js";
import { createSeededRng, extractVideoKey, normalizeText, nowIso, sha256Hex } from "../../shared/utils.js";
import { CorpusRepository, type InsertQuestionInput } from "./corpus-repo.js";
import { ExportRepository } from "./export-repo.js";
import { RunRepository } from "./run-repo.js";
import { ToolAuditRepository } from "./tool-audit-repo.js";
import {
  SCHEMA_SQL,
  type CallRole,
  type CreateRunInput,
  type ExportOptions,
  type IntegrityReport,
  type InterruptedCounts,
  type MaterialRecord,
  type MergedExportOptions,
  type MergedExportResult,
  type QuestionRecord,
  type ResultTurnRow,
  type RunStatus,
  type TargetQuestionRow,
  type TrainingSampleLine,
} from "./schema-sql.js";

export {
  createSeededRng,
  extractVideoKey,
  normalizeText,
  sha256Hex,
  validateMaxTurns,
};

export {
  formatSamplesJsonl,
  type AttemptStatus,
  type CallRole,
  type CallStatus,
  type CreateRunInput,
  type DedupPolicy,
  type ExportOptions,
  type IntegrityReport,
  type InterruptedCounts,
  type MaterialRecord,
  type MergedExportOptions,
  type MergedExportRecord,
  type MergedExportResult,
  type QuestionRecord,
  type ResultTurnRow,
  type RunItemStatus,
  type RunKind,
  type RunRecord,
  type RunStatus,
  type TargetQuestionRow,
  type TrainingMessage,
  type TrainingSampleLine,
  type TurnStatus,
} from "./schema-sql.js";

/**
 * Unified SQLite store facade backed by modular corpus, run, and export repositories.
 * Production callers use business actions; low-level constraint fixtures stay in test/.
 */
export class DataMakerStore {
  /** @internal Low-level connection handle (do not write raw SQL from production business modules). */
  private readonly db: DatabaseSync;
  private readonly task?: TaskSession;
  private readonly corpus: CorpusRepository;
  private readonly runs: RunRepository;
  private readonly exports: ExportRepository;

  constructor(databasePath: string, options: { readOnly?: boolean; busyTimeoutMs?: number } = {}) {
    if (!options.readOnly && databasePath !== ":memory:") {
      mkdirSync(dirname(databasePath), { recursive: true });
    }
    this.db = new DatabaseSync(databasePath, { readOnly: options.readOnly ?? false });
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? 5000};`);
    try {
      // Keep status aggregation off the temporary filesystem. No change to persistent DB settings.
      if (options.readOnly) this.db.exec("PRAGMA temp_store = MEMORY");
      if (!options.readOnly) {
        this.task = new TaskSession(this.db, "sft");
        if (databasePath !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL;");
        this.task.mutate(() => {
          this.db.exec(SCHEMA_SQL);
          ensureRunOwnerColumn(this.db, "runs");
        });
      }
    } catch (error) {
      try { this.task?.release(); } finally { this.db.close(); }
      throw error;
    }

    this.corpus = new CorpusRepository(this.db);
    this.runs = new RunRepository(this.db, this.task?.ownerToken);
    this.exports = new ExportRepository(this.db, this.corpus, this.runs);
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

  checkIntegrity(): IntegrityReport {
    const foreignKeyViolations = this.db.prepare("PRAGMA foreign_key_check").all();
    const integrityRows = this.db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
    const integrityCheck = integrityRows.map((row) => String(row.integrity_check));
    return {
      foreignKeyViolations,
      integrityCheck,
      ok: foreignKeyViolations.length === 0 && integrityCheck.length === 1 && integrityCheck[0] === "ok",
    };
  }

  hasTable(name: string): boolean {
    const row = this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(name);
    return row !== undefined;
  }

  // --- Corpus / Questions ---

  getMaterialVideoKeyMap(): Map<number, { videoKey: string; videoId: string }> {
    return this.corpus.getMaterialVideoKeyMap();
  }

  upsertMaterial(input: { videoId: string; content: string; sourcePath?: string | null; createdAt?: string }): MaterialRecord {
    return this.transaction(() => this.corpus.upsertMaterial(input));
  }

  insertQuestion(input: InsertQuestionInput): { record: QuestionRecord; inserted: boolean } {
    return this.transaction(() => this.corpus.insertQuestion(input));
  }

  insertQuestions(inputs: readonly InsertQuestionInput[], maxNew = Infinity): number {
    return this.transaction(() => {
      let inserted = 0;
      for (const input of inputs) {
        if (inserted >= maxNew) break;
        if (this.corpus.insertQuestion(input).inserted) inserted++;
      }
      return inserted;
    });
  }

  listProcessedVideoRows(profile?: string): Array<{ video_id: string; sha256: string }> {
    return this.corpus.listProcessedVideoRows(profile);
  }

  progressCounts(maxTurns: number, profile?: string) {
    return {...this.corpus.progressCounts(), unjudged:this.runs.countUnjudged(maxTurns, profile)};
  }

  materialKeys(skipProcessedProfile?: string, limit?: number) {
    return this.corpus.materialKeys(skipProcessedProfile, limit);
  }
  readSelected(ids: number[]) { return this.corpus.readSelected(ids); }

  listMaterials(): Array<{ id: number; video_id: string; content: string; sha256: string; source_path: string | null }> {
    return this.corpus.listAllMaterials();
  }

  listQuestionIdsForMaterialRun(materialId: number, generationRunId: number): number[] {
    return this.corpus.listQuestionIdsForMaterialRun(materialId, generationRunId);
  }

  // --- Runs / Dialogue State ---

  markInterruptedRuns(timestamp = nowIso()): InterruptedCounts {
    return this.transaction(() => this.runs.markInterruptedRuns(timestamp));
  }

  /** Call only after the worker pool has drained; successful results remain immutable. */
  interruptOwnedRun(runId: number, error?: string): InterruptedCounts {
    return this.transaction(() => this.runs.interruptOwnedRun(runId, error));
  }

  createRun(input: CreateRunInput): number {
    return this.transaction(() => this.runs.createRun(input));
  }

  finishRun(runId: number, status: Exclude<RunStatus, "running">, options: { finishedAt?: string; error?: string | null } = {}): void {
    return this.transaction(() => this.runs.finishRun(runId, status, options));
  }

  createRunItems(runId: number, questionIds: number[]): Map<number, number> {
    return this.transaction(() => this.runs.createRunItems(runId, questionIds));
  }

  startRunItem(runItemId: number, startedAt = nowIso()): void {
    return this.transaction(() => this.runs.startRunItem(runItemId, startedAt));
  }

  finishRunItemNonPass(
    runItemId: number,
    status: "drop" | "exhausted" | "error" | "interrupted",
    options: { finishedAt?: string; error?: string | null } = {},
  ): void {
    return this.transaction(() => this.runs.finishRunItemNonPass(runItemId, status, options));
  }

  createTurn(input: { runItemId: number; turnNo: number; userContent?: string | null; startedAt?: string }): number {
    return this.transaction(() => this.runs.createTurn(input));
  }

  finishTurnNonPass(
    turnId: number,
    status: "drop" | "exhausted" | "error" | "interrupted",
    options: { finishedAt?: string; error?: string | null } = {},
  ): void {
    return this.transaction(() => this.runs.finishTurnNonPass(turnId, status, options));
  }

  startAttempt(input: { turnId: number; attemptNo: number; startedAt?: string }): number {
    return this.transaction(() => this.runs.startAttempt(input));
  }

  recordAttemptAnswer(attemptId: number, answer: string): void {
    return this.transaction(() => this.runs.recordAttemptAnswer(attemptId, answer));
  }

  recordAttemptToolSteps(attemptId: number, steps: ToolStep[], createdAt = nowIso()): void {
    return this.transaction(() => this.runs.recordAttemptToolSteps(attemptId, steps, createdAt));
  }

  queryAttemptToolStepsMap(attemptIds: number[]): Map<number, ToolStep[]> {
    return this.runs.queryAttemptToolStepsMap(attemptIds);
  }

  finishAttemptReview(attemptId: number, review: Review, finishedAt = nowIso()): void {
    return this.transaction(() => this.runs.finishAttemptReview(attemptId, review, finishedAt));
  }

  finishAttemptError(attemptId: number, error: string, finishedAt = nowIso()): void {
    return this.transaction(() => this.runs.finishAttemptError(attemptId, error, finishedAt));
  }

  startModelCall(input: {
    runId: number;
    role: CallRole;
    turnId?: number | null;
    attemptId?: number | null;
    materialId?: number | null;
    inputRefs: Record<string, unknown>;
    startedAt?: string;
  }): number {
    return this.transaction(() => this.runs.startModelCall(input));
  }

  getModelCallStatus(callId: number): string | undefined {
    return this.runs.getModelCallStatus(callId);
  }

  finishModelCall(callId: number, outputText: string, finishedAt = nowIso()): void {
    return this.transaction(() => this.runs.finishModelCall(callId, outputText, finishedAt));
  }

  failModelCall(callId: number, error: string, options: { outputText?: string | null; finishedAt?: string } = {}): void {
    return this.transaction(() => this.runs.failModelCall(callId, error, options));
  }

  commitAnswer(callId: number, output: string, attemptId: number, answer: string, steps: ToolStep[] = []): void {
    this.transaction(() => {
      this.runs.finishModelCall(callId, output);
      this.runs.recordAttemptAnswer(attemptId, answer);
      this.runs.recordAttemptToolSteps(attemptId, steps);
    });
  }

  failDialogueAttempt(runItemId: number, turnId: number, attemptId: number, error: string): void {
    this.transaction(() => {
      this.runs.finishAttemptError(attemptId, error);
      this.runs.finishTurnNonPass(turnId, "error", { error });
      this.runs.finishRunItemNonPass(runItemId, "error", { error });
    });
  }

  commitJudgeOutcome(input: {
    runItemId: number;
    turnId: number;
    turnNo: number;
    attemptId: number;
    judgeCallId: number;
    judgeOutputText: string;
    review: Review;
    isFinalTurn: boolean;
    exhaustedBudget: boolean;
    finishedAt?: string;
  }): { resultId?: number } {
    return this.transaction(() => this.runs.commitJudgeOutcome(input));
  }

  finalizePassedRunItem(runItemId: number, turnCount: number, finishedAt = nowIso()): number {
    return this.transaction(() => this.runs.finalizePassedRunItem(runItemId, turnCount, finishedAt));
  }

  queryTargetQuestions(filter: {
    videoId?: string;
    questionIds?: number[];
    onlyUnjudged?: boolean;
    maxTurns?: number;
    generationProfile?: string;
  }): TargetQuestionRow[] {
    return this.runs.queryTargetQuestions(filter);
  }

  queryResultTurns(runId: number): ResultTurnRow[] {
    return this.runs.queryResultTurns(runId);
  }

  queryOutcomeCounts(runId: number): Record<string, number> {
    return this.runs.queryOutcomeCounts(runId);
  }

  /** Audit may finish after cancellation while the owning pool is still draining. */
  recordToolAttemptAudit(modelCallId: number, attempt: Readonly<ToolAttempt>): void {
    this.transaction(() => new ToolAuditRepository(this.db).record(modelCallId, attempt));
  }

  // --- Exports ---

  exportRunSamples(runId: number, options: ExportOptions = {}): TrainingSampleLine[] {
    return this.exports.exportRunSamples(runId, options);
  }

  exportRunJsonl(runId: number, options: ExportOptions = {}): string {
    return this.exports.exportRunJsonl(runId, options);
  }

  queryExportRuns(options: MergedExportOptions) {
    return this.exports.queryCandidateRuns(options);
  }

  exportMergedDataset(options: MergedExportOptions): MergedExportResult {
    return this.exports.exportMergedDataset(options);
  }
}
