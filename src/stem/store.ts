import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { protectedDatabaseFiles, resolveAndValidateOutputPlan } from "../shared/output-plan.js";
import { nonEmpty, validateMaxTurns } from "../shared/schema.js";
import { DatabaseTaskError, TaskSession } from "../shared/task-store.js";
import type { DatasetSplit } from "../shared/types.js";
import { sha256Hex } from "../shared/utils.js";
import { DEFAULT_DPO_RATIO, DEFAULT_TEST_RATIO } from "../synth/split-hash.js";
import { hasUnsafeStemContent, type StemBook } from "./corpus.js";
import { isStemPublicText } from "./public-text.js";

export type StemBookSplit = DatasetSplit;
export interface StemBookAssignment { bookId: string; revision: string; split: StemBookSplit }
export interface StemTaskClaim { taskId: string; token: string }
export interface StemMessage { role: "user" | "assistant"; content: string }

export class StemDuplicateQuestionError extends Error {
  constructor() { super("stem_duplicate_question: 问题已属于其他任务"); }
}

/** Hash the complete book ID, including any suffix that resembles a video part number. */
export function stemBookSplit(bookId: string): StemBookSplit {
  const digest = sha256Hex(`stem-book-v1:${nonEmpty(bookId, "book_id")}`);
  const bucket = Number.parseInt(digest.slice(0, 8), 16) / 0x1_0000_0000;
  if (bucket < DEFAULT_TEST_RATIO) return "test";
  if (bucket < DEFAULT_TEST_RATIO + DEFAULT_DPO_RATIO) return "dpo";
  return "train";
}

const APPLICATION_ID = 0x5354454d; // "STEM" in the SQLite file header
const CHECKPOINT_SCHEMA = `
  CREATE TABLE stem_checkpoints (
    task_id TEXT PRIMARY KEY REFERENCES stem_tasks(task_id), checkpoint_json TEXT NOT NULL
  );
`;
const SCHEMA = `
  CREATE TABLE stem_books (
    book_id TEXT PRIMARY KEY, split TEXT NOT NULL CHECK(split IN ('train','test','dpo')),
    revision TEXT NOT NULL, chapter_indexes TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1))
  );
  CREATE TABLE stem_tasks (
    task_id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES stem_books(book_id), revision TEXT NOT NULL,
    scope_key TEXT NOT NULL, chapter_indexes TEXT NOT NULL, variant TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('running','failed','skipped','completed')), token TEXT,
    messages_json TEXT, reason TEXT, audit_json TEXT
  );
  CREATE INDEX stem_tasks_book_revision ON stem_tasks(book_id, revision, state);
  CREATE TABLE stem_question_owners (question_key TEXT PRIMARY KEY, scope_key TEXT NOT NULL);
`;

/** Claim new, empty SQLite files atomically. An unrelated database must never acquire STEM tables or a writer lock. */
function initializeSchema(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const { application_id: applicationId } = db.prepare("PRAGMA application_id").get()!;
    const { user_version: version } = db.prepare("PRAGMA user_version").get()!;
    if (applicationId === 0 && version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      db.exec(`${SCHEMA} ${CHECKPOINT_SCHEMA} PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = 2`);
    } else if (applicationId !== APPLICATION_ID || version !== 2) {
      throw new Error("stem_database_mismatch: 需要独立的 STEM 数据库");
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function publicMessages(input: readonly StemMessage[]): StemMessage[] {
  if (!Array.isArray(input) || !input.length || input.length % 2 !== 0) {
    throw new Error("stem_invalid_dialogue: 对话必须包含完整的问答轮次");
  }
  validateMaxTurns(input.length / 2);
  return Array.from(input, (message, index) => {
    const role = index % 2 === 0 ? "user" : "assistant";
    if (message?.role !== role || typeof message.content !== "string" ||
        !isStemPublicText(message.content) || hasUnsafeStemContent(message.content)) {
      throw new Error("stem_invalid_dialogue: 需要交替的纯文本 user/assistant 消息");
    }
    return { role, content: message.content.trim() };
  });
}

function describeBook(book: StemBook) {
  const bookId = nonEmpty(book.bookId, "book_id");
  const chapters = [...book.chapters].sort((a, b) => a.index - b.index);
  const indexes = chapters.map(chapter => chapter.index);
  if (indexes.some(index => !Number.isSafeInteger(index) || index < 0) || new Set(indexes).size !== indexes.length) {
    throw new Error("stem_invalid_chapters: 章节索引必须唯一且为非负整数");
  }
  const revision = sha256Hex(JSON.stringify([book.title,
    chapters.map(c => [c.index, c.title, c.summary, c.startLine, c.endLine])]));
  return { bookId, revision, indexes };
}

export class StemStore {
  private readonly db: DatabaseSync;
  private readonly task: TaskSession;

  constructor(readonly databasePath: string) {
    if (databasePath !== ":memory:") mkdirSync(dirname(databasePath), { recursive: true });
    this.db = new DatabaseSync(databasePath);
    let session: TaskSession | undefined;
    try {
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON");
      initializeSchema(this.db);
      this.task = session = new TaskSession(this.db, "stem");
      this.task.mutate(() => {
        this.db.prepare("UPDATE stem_tasks SET state='failed', token=NULL, reason='interrupted' WHERE state='running'").run();
      });
    } catch (error) {
      try { session?.release(); } finally { this.db.close(); }
      throw error;
    }
  }

  get signal(): AbortSignal { return this.task.signal; }
  close(): void { try { this.task.release(); } finally { this.db.close(); } }

  /** Replace source membership as one transaction. Removed books keep their original split for a future import. */
  syncCorpus(books: readonly StemBook[]): StemBookAssignment[] {
    return this.task.mutate(() => {
      const seen = new Set<string>();
      this.db.prepare("UPDATE stem_books SET active=0 WHERE active=1").run();
      const assignments = books.map(book => {
        const descriptor = describeBook(book);
        if (seen.has(descriptor.bookId)) throw new Error("stem_duplicate_book: 重复的书籍 ID");
        seen.add(descriptor.bookId);
        return this.upsertBook(descriptor);
      });
      this.invalidateStaleClaims();
      return assignments;
    });
  }

  private upsertBook({ bookId, revision, indexes }: ReturnType<typeof describeBook>): StemBookAssignment {
    const row = this.db.prepare(`INSERT INTO stem_books (book_id, split, revision, chapter_indexes, active) VALUES (?,?,?,?,?)
      ON CONFLICT(book_id) DO UPDATE SET revision=excluded.revision, chapter_indexes=excluded.chapter_indexes, active=excluded.active
      RETURNING split`).get(bookId, stemBookSplit(bookId), revision, JSON.stringify(indexes), Number(indexes.length > 0))!;
    return { bookId, revision, split: row.split as StemBookSplit };
  }

  private invalidateStaleClaims(): void {
    this.db.prepare(`UPDATE stem_tasks SET state='failed', token=NULL, reason='source_changed' WHERE state='running'
      AND NOT EXISTS (SELECT 1 FROM stem_books b WHERE b.book_id=stem_tasks.book_id AND b.active=1 AND b.revision=stem_tasks.revision)`).run();
  }

  claimTask(book: Pick<StemBookAssignment, "bookId" | "revision">, chapterIndexes: readonly number[], variant = "default"): StemTaskClaim | null {
    const indexes = [...chapterIndexes].sort((a, b) => a - b);
    const chapterKey = JSON.stringify(indexes);
    const scopeKey = sha256Hex(JSON.stringify([book.bookId, indexes, nonEmpty(variant, "variant")]));
    const taskId = sha256Hex(JSON.stringify([scopeKey, book.revision]));
    return this.task.mutate(() => {
      const row = this.db.prepare("SELECT split, chapter_indexes FROM stem_books WHERE book_id=? AND revision=? AND active=1")
        .get(book.bookId, book.revision);
      if (!row) throw new Error("stem_stale_book: 书籍已失效或版本不匹配");
      if (row.split === "test") throw new Error("stem_test_held_out: 禁止使用留出的测试书籍合成");
      const available = new Set<number>(JSON.parse(String(row.chapter_indexes)));
      if (!indexes.length || indexes.length !== new Set(indexes).size || indexes.some(index => !available.has(index))) {
        throw new Error("stem_invalid_scope: 任务仅可使用当前版本中互不重复的已审章节");
      }
      const token = randomUUID();
      const result = this.db.prepare(`INSERT INTO stem_tasks (task_id, book_id, revision, scope_key, chapter_indexes, variant, state, token)
        VALUES (?,?,?,?,?,?,'running',?) ON CONFLICT(task_id) DO UPDATE SET state='running', token=excluded.token
        WHERE stem_tasks.state='failed'`)
        .run(taskId, book.bookId, book.revision, scopeKey, chapterKey, variant, token);
      return result.changes ? { taskId, token } : null;
    });
  }

  /** Keep private stage state separate from final public messages and failure metadata. */
  saveCheckpoint(claim: StemTaskClaim, checkpoint: unknown): void {
    const serialized = JSON.stringify(checkpoint);
    if (serialized === undefined) throw new Error("stem_invalid_checkpoint: 检查点必须可序列化为 JSON");
    this.task.mutate(() => {
      const saved = this.db.prepare(`INSERT INTO stem_checkpoints (task_id, checkpoint_json)
        SELECT task_id, ? FROM stem_tasks WHERE task_id=? AND token=? AND state='running'
        ON CONFLICT(task_id) DO UPDATE SET checkpoint_json=excluded.checkpoint_json`).run(serialized, claim.taskId, claim.token);
      if (!saved.changes) throw new Error("stem_stale_claim: 任务已失效");
    });
  }

  loadCheckpoint(claim: StemTaskClaim): unknown {
    if (!this.db.isOpen) throw new DatabaseTaskError("database_owner_lost");
    const row = this.db.prepare(`SELECT t.task_id, c.checkpoint_json FROM runtime_task_lock AS owner
      LEFT JOIN stem_tasks AS t ON t.task_id=? AND t.token=? AND t.state='running'
      LEFT JOIN stem_checkpoints AS c ON c.task_id=t.task_id
      WHERE owner.lock_key='writer' AND owner.owner_token=?`).get(claim.taskId, claim.token, this.task.ownerToken);
    if (!row) throw new DatabaseTaskError("database_owner_lost");
    if (row.task_id === null) throw new Error("stem_stale_claim: 任务已失效");
    return row.checkpoint_json === null ? undefined : JSON.parse(String(row.checkpoint_json));
  }

  completeTask(claim: StemTaskClaim, messages: readonly StemMessage[], audit?: unknown): void {
    const clean = publicMessages(messages);
    // Case and superscripts carry meaning in SI quantities (mW/MW, m²), even in otherwise identical prose.
    const questionKey = sha256Hex(clean[0].content.normalize("NFC").replace(/\s+/gu, " "));
    this.task.mutate(() => {
      const row = this.db.prepare("SELECT scope_key FROM stem_tasks WHERE task_id=? AND state='running' AND token=?").get(claim.taskId, claim.token);
      if (!row) throw new Error("stem_stale_claim: 任务已失效");
      this.db.prepare("INSERT OR IGNORE INTO stem_question_owners VALUES (?,?)").run(questionKey, row.scope_key);
      const owner = this.db.prepare("SELECT scope_key FROM stem_question_owners WHERE question_key=?").get(questionKey)!;
      if (owner.scope_key !== row.scope_key) throw new StemDuplicateQuestionError();
      this.finishTask(claim, "completed", JSON.stringify(clean), null, audit);
    });
  }

  skipTask(claim: StemTaskClaim, reason: string, audit?: unknown): void {
    this.task.mutate(() => this.finishTask(claim, "skipped", null, reason, audit));
  }

  failTask(claim: StemTaskClaim, reason: string, audit?: unknown): void {
    this.task.mutate(() => this.finishTask(claim, "failed", null, reason, audit));
  }

  private finishTask(claim: StemTaskClaim, state: string, messages: string | null, reason: string | null, audit: unknown): void {
    const result = this.db.prepare(`UPDATE stem_tasks SET state=?, messages_json=?, reason=?, audit_json=?, token=NULL
      WHERE task_id=? AND token=? AND state='running'`).run(state, messages, reason, JSON.stringify(audit ?? null), claim.taskId, claim.token);
    if (!result.changes) throw new Error("stem_stale_claim: 任务已失效");
    if (state === "completed" || state === "skipped") {
      this.db.prepare("DELETE FROM stem_checkpoints WHERE task_id=?").run(claim.taskId);
    }
  }

  /** Stage a whole snapshot next to its destination. A failed write leaves the last published dataset intact. */
  exportTrain(path: string): number {
    const { output } = resolveAndValidateOutputPlan({ output: path }, protectedDatabaseFiles(this.databasePath));
    const rows = this.db.prepare(`SELECT t.messages_json FROM stem_tasks t JOIN stem_books b ON b.book_id=t.book_id AND b.revision=t.revision
      WHERE b.active=1 AND b.split='train' AND t.state='completed' ORDER BY b.book_id, t.chapter_indexes, t.variant, t.task_id`);
    mkdirSync(dirname(output), { recursive: true });
    const temporary = join(dirname(output), `.${basename(output)}.${randomUUID()}.tmp`);
    const fd = openSync(temporary, "wx", 0o600);
    let count = 0;
    try {
      try {
        for (const row of rows.iterate()) {
          const messages = publicMessages(JSON.parse(String(row.messages_json)));
          writeFileSync(fd, JSON.stringify({ messages }) + "\n", "utf8");
          count++;
        }
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temporary, output);
    } catch (error) {
      unlinkSync(temporary);
      throw error;
    }
    return count;
  }
}
