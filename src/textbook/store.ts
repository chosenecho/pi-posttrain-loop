import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { protectedDatabaseFiles, resolveAndValidateOutputPlan } from "../shared/output-plan.js";
import { nonEmpty, validateMaxTurns } from "../shared/schema.js";
import { DatabaseTaskError, TaskSession } from "../shared/task-store.js";
import { sha256Hex } from "../shared/utils.js";
import type { TextbookDialogueResult } from "./dialogue.js";
import type { TextbookMessage } from "./roles.js";
import {
  hasUnsafeTextbookContent,
  isTextbookPublicText,
  type TextbookBook,
  type TextbookChapter,
} from "./safety.js";

export type { TextbookMessage };

export interface TextbookBookRecord {
  bookId: string;
  title: string;
  revision: string;
  chapterIndexes: number[];
  active: boolean;
}

export const TEXTBOOK_PROFILES = ["short", "medium", "long"] as const;
export type TextbookProfile = typeof TEXTBOOK_PROFILES[number];

interface TextbookQuestionInput {
  profile: TextbookProfile;
  chapterIndexes: number[];
  question: string;
  quantitative: boolean;
  kind: string;
  anchors?: Array<{ chapterIndex: number; quote: string }>;
}

export interface TextbookQuestion extends TextbookQuestionInput {
  id: string;
  bookId: string;
  revision: string;
}

export interface TextbookTaskClaim {
  taskId: string;
  token: string;
}

export interface TextbookStatusSummary {
  totalBooks: number;
  activeBooks: number;
  totalTasks: number;
  completedTasks: number;
  skippedTasks: number;
  failedTasks: number;
  runningTasks: number;
  books: Array<{
    bookId: string;
    title: string;
    chapters: number[];
    completedTasks: number;
  }>;
}

export class TextbookDuplicateQuestionError extends Error {
  constructor() { super("textbook_duplicate_question: 问题已属于其他任务"); }
}

const APPLICATION_ID = 0x5354454d; // "TEXTBOOK" in the SQLite file header
const SCHEMA_VERSION = 4;

const STAGED_SCHEMA = `
  ALTER TABLE textbook_books ADD COLUMN source_sha256 TEXT;
  ALTER TABLE textbook_chapters ADD COLUMN full_text TEXT;
  CREATE TABLE textbook_questions (
    id TEXT PRIMARY KEY,
    book_id TEXT NOT NULL REFERENCES textbook_books(book_id),
    revision TEXT NOT NULL,
    profile TEXT NOT NULL CHECK(profile IN ('short','medium','long')),
    chapter_indexes TEXT NOT NULL,
    question TEXT NOT NULL,
    question_key TEXT NOT NULL,
    quantitative INTEGER NOT NULL CHECK(quantitative IN (0,1)),
    kind TEXT NOT NULL,
    anchors_json TEXT,
    review_state TEXT CHECK(review_state IN ('pass','drop')),
    messages_json TEXT,
    audit_json TEXT,
    reason TEXT,
    UNIQUE(book_id, revision, profile, chapter_indexes),
    UNIQUE(revision, profile, question_key)
  );
  CREATE INDEX textbook_questions_profile_review ON textbook_questions(profile, review_state);
`;

const SCHEMA = `
  CREATE TABLE textbook_books (
    book_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    revision TEXT NOT NULL,
    chapter_indexes TEXT NOT NULL,
    active INTEGER NOT NULL CHECK(active IN (0,1))
  );
  CREATE TABLE textbook_chapters (
    book_id TEXT NOT NULL REFERENCES textbook_books(book_id),
    chapter_index INTEGER NOT NULL CHECK(chapter_index >= 0),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    start_line INTEGER NOT NULL CHECK(start_line >= 1),
    end_line INTEGER NOT NULL CHECK(end_line >= start_line),
    PRIMARY KEY (book_id, chapter_index)
  );
  CREATE TABLE textbook_tasks (
    task_id TEXT PRIMARY KEY,
    book_id TEXT NOT NULL REFERENCES textbook_books(book_id),
    revision TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    chapter_indexes TEXT NOT NULL,
    variant TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('running','failed','skipped','completed')),
    token TEXT,
    messages_json TEXT,
    reason TEXT,
    audit_json TEXT
  );
  CREATE INDEX textbook_tasks_book_revision ON textbook_tasks(book_id, revision, state);
  CREATE TABLE textbook_question_owners (question_key TEXT PRIMARY KEY, scope_key TEXT NOT NULL);
  CREATE TABLE textbook_checkpoints (
    task_id TEXT PRIMARY KEY REFERENCES textbook_tasks(task_id),
    checkpoint_json TEXT NOT NULL
  );
`;

/** Claim new, empty SQLite files atomically. An unrelated database must never acquire TEXTBOOK tables or a writer lock. */
function initializeSchema(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const { application_id: applicationId } = db.prepare("PRAGMA application_id").get()!;
    const { user_version: version } = db.prepare("PRAGMA user_version").get()!;
    if (applicationId === 0 && version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      db.exec(`${SCHEMA} ${STAGED_SCHEMA} PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${SCHEMA_VERSION}`);
    } else if (applicationId === APPLICATION_ID && version === 3) {
      db.exec(`${STAGED_SCHEMA} PRAGMA user_version = ${SCHEMA_VERSION}`);
    } else if (applicationId !== APPLICATION_ID || version !== SCHEMA_VERSION) {
      throw new Error(`textbook_database_mismatch: 需要独立的 TEXTBOOK v${SCHEMA_VERSION} 数据库`);
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function assertReadOnlySchema(db: DatabaseSync): void {
  const { application_id: applicationId } = db.prepare("PRAGMA application_id").get()!;
  const { user_version: version } = db.prepare("PRAGMA user_version").get()!;
  if (applicationId !== APPLICATION_ID || version !== SCHEMA_VERSION) {
    throw new Error(`textbook_database_mismatch: 需要独立的 TEXTBOOK v${SCHEMA_VERSION} 数据库`);
  }
}

function publicMessages(input: readonly TextbookMessage[]): TextbookMessage[] {
  if (!Array.isArray(input) || !input.length || input.length % 2 !== 0) {
    throw new Error("textbook_invalid_dialogue: 对话必须包含完整的问答轮次");
  }
  validateMaxTurns(input.length / 2);
  return Array.from(input, (message, index) => {
    const role = index % 2 === 0 ? "user" : "assistant";
    if (message?.role !== role || typeof message.content !== "string" ||
        !isTextbookPublicText(message.content) || hasUnsafeTextbookContent(message.content)) {
      throw new Error("textbook_invalid_dialogue: 需要交替的纯文本 user/assistant 消息");
    }
    return { role, content: message.content.trim() };
  });
}

function describeBook(book: TextbookBook) {
  const bookId = nonEmpty(book.bookId, "book_id");
  const title = nonEmpty(book.title, "book.title");
  if (hasUnsafeTextbookContent(title)) {
    throw new Error(`textbook_unsafe_book: 教材标题命中安全过滤规则 (${bookId})`);
  }
  const chapters = [...book.chapters].sort((a, b) => a.index - b.index);
  const indexes = chapters.map((chapter) => chapter.index);
  if (indexes.some((index) => !Number.isSafeInteger(index) || index < 0) || new Set(indexes).size !== indexes.length) {
    throw new Error("textbook_invalid_chapters: 章节索引必须唯一且为非负整数");
  }
  const normalizedChapters: TextbookChapter[] = chapters.map((c) => {
    const chTitle = nonEmpty(c.title, "chapter.title");
    const summary = nonEmpty(c.summary, "chapter.summary");
    if (hasUnsafeTextbookContent(chTitle) || hasUnsafeTextbookContent(summary)) {
      throw new Error(`textbook_unsafe_chapter: 章节内容命中安全过滤规则 (${bookId}/${c.index})`);
    }
    return {
      index: c.index,
      title: chTitle,
      summary,
      startLine: c.startLine,
      endLine: c.endLine,
      fullText: c.fullText,
    };
  });
  const sourceSha256 = book.sourceSha256;
  const revision = sha256Hex(JSON.stringify([
    title,
    normalizedChapters.map((c) => [c.index, c.title, c.summary, c.startLine, c.endLine,
      ...(c.fullText === undefined ? [] : [sha256Hex(c.fullText)])]),
    ...(sourceSha256 === undefined ? [] : [sourceSha256]),
  ]));
  return { bookId, title, revision, indexes, chapters: normalizedChapters, sourceSha256 };
}

export class TextbookStore {
  private readonly db: DatabaseSync;
  readonly readOnly: boolean;
  private readonly task?: TaskSession;

  constructor(readonly databasePath: string, options: { readOnly?: boolean } = {}) {
    this.readOnly = options.readOnly ?? false;
    if (!this.readOnly && databasePath !== ":memory:") mkdirSync(dirname(databasePath), { recursive: true });
    this.db = new DatabaseSync(databasePath, { readOnly: this.readOnly });
    let session: TaskSession | undefined;
    try {
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON");
      if (this.readOnly) {
        assertReadOnlySchema(this.db);
      } else {
        initializeSchema(this.db);
        this.task = session = new TaskSession(this.db, "textbook");
        this.task.mutate(() => {
          this.db.prepare("UPDATE textbook_tasks SET state='failed', token=NULL, reason='interrupted' WHERE state='running'").run();
        });
      }
    } catch (error) {
      try { session?.release(); } finally { this.db.close(); }
      throw error;
    }
  }

  get signal(): AbortSignal | undefined { return this.task?.signal; }

  close(): void {
    try { this.task?.release(); } finally { this.db.close(); }
  }

  private requireTask(): TaskSession {
    if (!this.task) throw new Error("只读 TextbookStore 不支持写操作");
    return this.task;
  }

  /** Upsert one pre-ingested book and its chapter summaries into `textbook.sqlite`. */
  upsertBook(book: TextbookBook): TextbookBookRecord {
    const descriptor = describeBook(book);
    return this.requireTask().mutate(() => {
      const record = this.writeBook(descriptor);
      this.invalidateStaleClaims();
      return record;
    });
  }

  /** Replace active book membership as one transaction. */
  syncBooks(books: Iterable<TextbookBook>): TextbookBookRecord[] {
    return this.requireTask().mutate(() => {
      const seen = new Set<string>();
      const records: TextbookBookRecord[] = [];
      this.db.prepare("UPDATE textbook_books SET active=0 WHERE active=1").run();
      for (const book of books) {
        const descriptor = describeBook(book);
        if (seen.has(descriptor.bookId)) throw new Error("textbook_duplicate_book: 重复的书籍 ID");
        seen.add(descriptor.bookId);
        records.push(this.writeBook(descriptor));
      }
      this.invalidateStaleClaims();
      return records;
    });
  }

  private writeBook(descriptor: ReturnType<typeof describeBook>): TextbookBookRecord {
    const active = descriptor.indexes.length > 0;
    const previous = this.db.prepare("SELECT revision FROM textbook_books WHERE book_id = ?").get(descriptor.bookId);
    this.db.prepare(`
      INSERT INTO textbook_books (book_id, title, revision, chapter_indexes, active, source_sha256)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(book_id) DO UPDATE SET
        title = excluded.title,
        revision = excluded.revision,
        chapter_indexes = excluded.chapter_indexes,
        active = excluded.active,
        source_sha256 = excluded.source_sha256
    `).run(descriptor.bookId, descriptor.title, descriptor.revision, JSON.stringify(descriptor.indexes), Number(active), descriptor.sourceSha256 ?? null);

    if (previous?.revision !== descriptor.revision) {
      this.db.prepare("DELETE FROM textbook_chapters WHERE book_id = ?").run(descriptor.bookId);
      const insertChapter = this.db.prepare(`
        INSERT INTO textbook_chapters (book_id, chapter_index, title, summary, start_line, end_line, full_text)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const c of descriptor.chapters) {
        insertChapter.run(descriptor.bookId, c.index, c.title, c.summary, c.startLine, c.endLine, c.fullText ?? null);
      }
    }
    return {
      bookId: descriptor.bookId,
      title: descriptor.title,
      revision: descriptor.revision,
      chapterIndexes: descriptor.indexes,
      active,
    };
  }

  private invalidateStaleClaims(): void {
    this.db.prepare(`
      UPDATE textbook_tasks SET state='failed', token=NULL, reason='source_changed'
      WHERE state='running'
        AND NOT EXISTS (
          SELECT 1 FROM textbook_books b
          WHERE b.book_id=textbook_tasks.book_id AND b.active=1 AND b.revision=textbook_tasks.revision
        )
    `).run();
  }

  /** Lists all active pre-ingested books along with their chapters and revision. */
  listActiveBooks(bookId?: string, onlyWithOcr = false): Array<{ record: TextbookBookRecord; book: TextbookBook }> {
    const bookRows = (bookId !== undefined
      ? this.db.prepare("SELECT book_id, title, revision, chapter_indexes, active FROM textbook_books WHERE active = 1 AND book_id = ? ORDER BY book_id").all(bookId)
      : this.db.prepare("SELECT book_id, title, revision, chapter_indexes, active FROM textbook_books WHERE active = 1 ORDER BY book_id").all()
    ) as Array<{ book_id: string; title: string; revision: string; chapter_indexes: string; active: number }>;

    const chapterStmt = this.db.prepare(`
      SELECT chapter_index, title, summary, start_line, end_line
      FROM textbook_chapters
      WHERE book_id = ? ${onlyWithOcr ? "AND full_text IS NOT NULL" : ""}
      ORDER BY chapter_index
    `);

    return bookRows.map((row) => {
      const chapterRows = chapterStmt.all(row.book_id) as Array<{
        chapter_index: number;
        title: string;
        summary: string;
        start_line: number;
        end_line: number;
      }>;
      const chapters: TextbookChapter[] = chapterRows.map((c) => ({
        index: Number(c.chapter_index),
        title: c.title,
        summary: c.summary,
        startLine: Number(c.start_line),
        endLine: Number(c.end_line),
      }));
      const record: TextbookBookRecord = {
        bookId: row.book_id,
        title: row.title,
        revision: row.revision,
        chapterIndexes: JSON.parse(row.chapter_indexes) as number[],
        active: Boolean(row.active),
      };
      return {
        record,
        book: { bookId: row.book_id, title: row.title, chapters },
      };
    }).filter(({ book }) => !onlyWithOcr || book.chapters.length > 0);
  }

  hasQuestionGroup(record: TextbookBookRecord, profile: TextbookProfile, chapterIndexes: readonly number[]): boolean {
    const chapterKey = JSON.stringify([...chapterIndexes].sort((a, b) => a - b));
    return Boolean(this.db.prepare(`
      SELECT 1 FROM textbook_questions WHERE book_id=? AND revision=? AND profile=? AND chapter_indexes=?
    `).get(record.bookId, record.revision, profile, chapterKey));
  }

  saveQuestion(record: TextbookBookRecord, input: TextbookQuestionInput): boolean {
    const question = nonEmpty(input.question, "textbook question");
    if (!isTextbookPublicText(question) || hasUnsafeTextbookContent(question)) {
      throw new Error("textbook_invalid_question: 题干需要是可导出的纯文本");
    }
    const indexes = [...input.chapterIndexes].sort((a, b) => a - b);
    const chapterKey = JSON.stringify(indexes);
    const questionKey = sha256Hex(question.normalize("NFC").replace(/\s+/gu, " "));
    const id = sha256Hex(JSON.stringify([record.bookId, record.revision, input.profile, indexes]));
    return this.requireTask().mutate(() => {
      const book = this.db.prepare("SELECT 1 FROM textbook_books WHERE book_id=? AND revision=? AND active=1")
        .get(record.bookId, record.revision);
      const available = this.db.prepare(`
        SELECT chapter_index FROM textbook_chapters WHERE book_id=? AND full_text IS NOT NULL
      `).all(record.bookId);
      const availableIndexes = new Set(available.map((row) => Number(row.chapter_index)));
      if (!book || !indexes.length || new Set(indexes).size !== indexes.length || indexes.some((index) => !availableIndexes.has(index))) {
        throw new Error("textbook_invalid_scope: 出题范围必须属于当前教材版本且已入库 OCR 正文");
      }
      const result = this.db.prepare(`
        INSERT INTO textbook_questions (id,book_id,revision,profile,chapter_indexes,question,question_key,quantitative,kind,anchors_json)
        SELECT ?,?,?,?,?,?,?,?,?,?
        WHERE NOT EXISTS (
          SELECT 1 FROM textbook_questions q JOIN textbook_books b ON b.book_id=q.book_id AND b.revision=q.revision
          WHERE b.active=1 AND q.profile=? AND q.question_key=?
        )
        ON CONFLICT(book_id,revision,profile,chapter_indexes) DO NOTHING
      `).run(id, record.bookId, record.revision, input.profile, chapterKey, question, questionKey,
        Number(input.quantitative), input.kind, input.anchors ? JSON.stringify(input.anchors) : null, input.profile, questionKey);
      return Boolean(result.changes);
    });
  }

  listQuestions(profile: TextbookProfile, options: { onlyUnjudged?: boolean; limit?: number } = {}): TextbookQuestion[] {
    const rows = this.db.prepare(`
      SELECT q.* FROM textbook_questions q JOIN textbook_books b ON b.book_id=q.book_id AND b.revision=q.revision
      WHERE b.active=1 AND q.profile=? AND (?=0 OR q.review_state IS NULL)
      ORDER BY q.rowid LIMIT ?
    `).all(profile, Number(options.onlyUnjudged ?? false), options.limit ?? -1);
    return rows.map((row) => ({
      id: String(row.id), bookId: String(row.book_id), revision: String(row.revision),
      profile, question: String(row.question), chapterIndexes: JSON.parse(String(row.chapter_indexes)) as number[],
      quantitative: Boolean(row.quantitative), kind: String(row.kind),
      ...(row.anchors_json ? { anchors: JSON.parse(String(row.anchors_json)) as TextbookQuestion["anchors"] } : {}),
    }));
  }

  loadQuestionBook(question: TextbookQuestion): TextbookBook {
    const book = this.db.prepare(`SELECT title, source_sha256 FROM textbook_books WHERE book_id=? AND revision=? AND active=1`)
      .get(question.bookId, question.revision);
    if (!book) throw new Error("textbook_stale_book: 题目的教材版本已失效");
    const chapter = this.db.prepare(`
      SELECT title, summary, start_line, end_line, full_text FROM textbook_chapters WHERE book_id=? AND chapter_index=?
    `);
    const chapters = question.chapterIndexes.map((index) => {
      const row = chapter.get(question.bookId, index);
      if (!row || typeof row.full_text !== "string") throw new Error(`textbook_missing_ocr: ${question.bookId}/${index}`);
      return { index, title: String(row.title), summary: String(row.summary), startLine: Number(row.start_line),
        endLine: Number(row.end_line), fullText: row.full_text };
    });
    return { bookId: question.bookId, title: String(book.title), chapters,
      ...(typeof book.source_sha256 === "string" ? { sourceSha256: book.source_sha256 } : {}) };
  }

  saveQuestionReview(question: TextbookQuestion, result: TextbookDialogueResult): void {
    const messages = result.status === "pass" ? publicMessages(result.messages) : null;
    if (messages && (messages.length !== 2 || messages[0].content !== question.question)) {
      throw new Error("textbook_invalid_dialogue: 样本必须是一组与题库题干一致的问答");
    }
    this.requireTask().mutate(() => {
      const update = this.db.prepare(`
        UPDATE textbook_questions SET review_state=?, messages_json=?, audit_json=?, reason=?
        WHERE id=? AND question=? AND EXISTS (
          SELECT 1 FROM textbook_books b WHERE b.book_id=textbook_questions.book_id AND b.revision=textbook_questions.revision AND b.active=1
        )
      `).run(result.status, messages ? JSON.stringify(messages) : null, JSON.stringify(result.audit), result.reason ?? null,
        question.id, question.question);
      if (!update.changes) throw new Error("textbook_stale_question: 题目或教材版本已失效");
    });
  }

  listProfiles() {
    const rows = this.db.prepare(`
      SELECT q.profile, count(*) AS total,
             sum(q.review_state IS NULL) AS unjudged,
             sum(q.review_state IS 'pass') AS passed, sum(q.review_state IS 'drop') AS dropped
      FROM textbook_questions q JOIN textbook_books b ON b.book_id=q.book_id AND b.revision=q.revision
      WHERE b.active=1 GROUP BY q.profile
    `).all();
    return TEXTBOOK_PROFILES.map((profile) => {
      const row = rows.find((entry) => entry.profile === profile);
      return { profile, total: Number(row?.total ?? 0), unjudged: Number(row?.unjudged ?? 0),
        passed: Number(row?.passed ?? 0), dropped: Number(row?.dropped ?? 0) };
    });
  }

  getStatusSummary(): TextbookStatusSummary {
    const bookRows = this.db.prepare(`
      SELECT b.book_id, b.title, b.chapter_indexes, b.active,
             COALESCE(SUM(CASE WHEN t.state = 'completed' AND t.revision = b.revision THEN 1 ELSE 0 END), 0) AS completed_tasks
      FROM textbook_books b
      LEFT JOIN textbook_tasks t ON t.book_id = b.book_id
      GROUP BY b.book_id
      ORDER BY b.book_id
    `).all() as Array<{
      book_id: string;
      title: string;
      chapter_indexes: string;
      active: number;
      completed_tasks: number;
    }>;

    const counts = this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN state = 'completed' THEN 1 ELSE 0 END), 0) AS completed,
        COALESCE(SUM(CASE WHEN state = 'skipped' THEN 1 ELSE 0 END), 0) AS skipped,
        COALESCE(SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
        COALESCE(SUM(CASE WHEN state = 'running' THEN 1 ELSE 0 END), 0) AS running
      FROM textbook_tasks
    `).get() as { total: number; completed: number; skipped: number; failed: number; running: number };

    const activeBookRows = bookRows.filter((b) => Boolean(b.active));
    return {
      totalBooks: bookRows.length,
      activeBooks: activeBookRows.length,
      totalTasks: Number(counts.total ?? 0),
      completedTasks: Number(counts.completed ?? 0),
      skippedTasks: Number(counts.skipped ?? 0),
      failedTasks: Number(counts.failed ?? 0),
      runningTasks: Number(counts.running ?? 0),
      books: activeBookRows.map((b) => ({
        bookId: b.book_id,
        title: b.title,
        chapters: JSON.parse(b.chapter_indexes) as number[],
        completedTasks: Number(b.completed_tasks ?? 0),
      })),
    };
  }

  claimTask(book: Pick<TextbookBookRecord, "bookId" | "revision">, chapterIndexes: readonly number[], variant = "default"): TextbookTaskClaim | null {
    const indexes = [...chapterIndexes].sort((a, b) => a - b);
    const chapterKey = JSON.stringify(indexes);
    const scopeKey = sha256Hex(JSON.stringify([book.bookId, indexes, nonEmpty(variant, "variant")]));
    const taskId = sha256Hex(JSON.stringify([scopeKey, book.revision]));
    return this.requireTask().mutate(() => {
      const row = this.db.prepare("SELECT chapter_indexes FROM textbook_books WHERE book_id=? AND revision=? AND active=1")
        .get(book.bookId, book.revision);
      if (!row) throw new Error("textbook_stale_book: 书籍已失效或版本不匹配");
      const available = new Set<number>(JSON.parse(String(row.chapter_indexes)));
      if (!indexes.length || indexes.length !== new Set(indexes).size || indexes.some((index) => !available.has(index))) {
        throw new Error("textbook_invalid_scope: 任务仅可使用当前版本中互不重复的已入库章节");
      }
      const token = randomUUID();
      const result = this.db.prepare(`
        INSERT INTO textbook_tasks (task_id, book_id, revision, scope_key, chapter_indexes, variant, state, token)
        VALUES (?,?,?,?,?,?,'running',?)
        ON CONFLICT(task_id) DO UPDATE SET state='running', token=excluded.token
        WHERE textbook_tasks.state='failed'
      `).run(taskId, book.bookId, book.revision, scopeKey, chapterKey, variant, token);
      return result.changes ? { taskId, token } : null;
    });
  }

  /** Keep private stage state separate from final public messages and failure metadata. */
  saveCheckpoint(claim: TextbookTaskClaim, checkpoint: unknown): void {
    const serialized = JSON.stringify(checkpoint);
    if (serialized === undefined) throw new Error("textbook_invalid_checkpoint: 检查点必须可序列化为 JSON");
    this.requireTask().mutate(() => {
      const saved = this.db.prepare(`
        INSERT INTO textbook_checkpoints (task_id, checkpoint_json)
        SELECT task_id, ? FROM textbook_tasks WHERE task_id=? AND token=? AND state='running'
        ON CONFLICT(task_id) DO UPDATE SET checkpoint_json=excluded.checkpoint_json
      `).run(serialized, claim.taskId, claim.token);
      if (!saved.changes) throw new Error("textbook_stale_claim: 任务已失效");
    });
  }

  loadCheckpoint(claim: TextbookTaskClaim): unknown {
    const task = this.requireTask();
    if (!this.db.isOpen) throw new DatabaseTaskError("database_owner_lost");
    const row = this.db.prepare(`
      SELECT t.task_id, c.checkpoint_json FROM runtime_task_lock AS owner
      LEFT JOIN textbook_tasks AS t ON t.task_id=? AND t.token=? AND t.state='running'
      LEFT JOIN textbook_checkpoints AS c ON c.task_id=t.task_id
      WHERE owner.lock_key='writer' AND owner.owner_token=?
    `).get(claim.taskId, claim.token, task.ownerToken);
    if (!row) throw new DatabaseTaskError("database_owner_lost");
    if (row.task_id === null) throw new Error("textbook_stale_claim: 任务已失效");
    return row.checkpoint_json === null ? undefined : JSON.parse(String(row.checkpoint_json));
  }

  completeTask(claim: TextbookTaskClaim, messages: readonly TextbookMessage[], audit?: unknown): void {
    const clean = publicMessages(messages);
    // Case and superscripts carry meaning in SI quantities (mW/MW, m²), even in otherwise identical prose.
    const questionKey = sha256Hex(clean[0].content.normalize("NFC").replace(/\s+/gu, " "));
    this.requireTask().mutate(() => {
      const row = this.db.prepare("SELECT scope_key FROM textbook_tasks WHERE task_id=? AND state='running' AND token=?").get(claim.taskId, claim.token);
      if (!row) throw new Error("textbook_stale_claim: 任务已失效");
      this.db.prepare("INSERT OR IGNORE INTO textbook_question_owners VALUES (?,?)").run(questionKey, row.scope_key);
      const owner = this.db.prepare("SELECT scope_key FROM textbook_question_owners WHERE question_key=?").get(questionKey)!;
      if (owner.scope_key !== row.scope_key) throw new TextbookDuplicateQuestionError();
      this.finishTask(claim, "completed", JSON.stringify(clean), null, audit);
    });
  }

  skipTask(claim: TextbookTaskClaim, reason: string, audit?: unknown): void {
    this.requireTask().mutate(() => this.finishTask(claim, "skipped", null, reason, audit));
  }

  failTask(claim: TextbookTaskClaim, reason: string, audit?: unknown): void {
    this.requireTask().mutate(() => this.finishTask(claim, "failed", null, reason, audit));
  }

  private finishTask(claim: TextbookTaskClaim, state: string, messages: string | null, reason: string | null, audit: unknown): void {
    const result = this.db.prepare(`
      UPDATE textbook_tasks SET state=?, messages_json=?, reason=?, audit_json=?, token=NULL
      WHERE task_id=? AND token=? AND state='running'
    `).run(state, messages, reason, JSON.stringify(audit ?? null), claim.taskId, claim.token);
    if (!result.changes) throw new Error("textbook_stale_claim: 任务已失效");
    if (state === "completed" || state === "skipped") {
      this.db.prepare("DELETE FROM textbook_checkpoints WHERE task_id=?").run(claim.taskId);
    }
  }

  /** Stage a whole snapshot next to its destination. A failed write leaves the last published dataset intact. */
  exportJsonl(path: string): number {
    const { output } = resolveAndValidateOutputPlan({ output: path }, protectedDatabaseFiles(this.databasePath));
    const rows = this.db.prepare(`
      SELECT t.messages_json, t.book_id, t.chapter_indexes, t.variant AS profile, t.task_id AS id
      FROM textbook_tasks t
      JOIN textbook_books b ON b.book_id=t.book_id AND b.revision=t.revision
      WHERE b.active=1 AND t.state='completed'
      UNION ALL
      SELECT q.messages_json, q.book_id, q.chapter_indexes, q.profile, q.id
      FROM textbook_questions q
      JOIN textbook_books b ON b.book_id=q.book_id AND b.revision=q.revision
      WHERE b.active=1 AND q.review_state='pass'
      ORDER BY 2, 3, 4, 5
    `);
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
