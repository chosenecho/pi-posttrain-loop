import { existsSync } from "node:fs";
import { createPiClient, readEngineConfig, type PiClient } from "../engine/index.js";
import { combineSignals, throwIfAborted } from "../shared/cancellation.js";
import { runConcurrentPool } from "../shared/concurrency.js";
import { protectedDatabaseFiles, resolveAndValidateOutputPlan } from "../shared/output-plan.js";
import {
  DEFAULT_EVAL_DB,
  DEFAULT_MAIN_DB,
  DEFAULT_TEXTBOOK_CORPUS_DB,
  DEFAULT_TEXTBOOK_DB,
  DEFAULT_WEIMINGZI_CORPUS_DB,
} from "../shared/paths.js";
import { PublicError } from "../shared/public-error.js";
import { validateConcurrency } from "../shared/schema.js";
import { shuffleInPlace } from "../shared/utils.js";
import { loadTextbookSkill } from "./assets.js";
import { runTextbookQuestionDialogue } from "./question-dialogue.js";
import {
  drawTextbookQuestionScope,
  generateTextbookQuestion,
  loadTextbookQuestionRole,
  parseTextbookProfile,
} from "./question-gen.js";
import type { TextbookScope } from "./roles.js";
import type { TextbookBook } from "./safety.js";
import { TextbookStore, type TextbookBookRecord, type TextbookProfile } from "./store.js";

export const DEFAULT_TEXTBOOK_QUESTIONS_LIMIT = 10;

interface StageOptions {
  dbPath?: string;
  profile?: TextbookProfile;
  limit?: number;
  concurrency?: number;
  promptsDir?: string;
  client?: PiClient;
  signal?: AbortSignal;
}

interface StageProgress {
  attempted: number;
  failed: number;
  errors: Record<string, number>;
}

interface QuestionGroup {
  record: TextbookBookRecord;
  book: TextbookBook;
  chapterIndexes: number[];
}

function openStage(options: StageOptions) {
  const { db } = resolveAndValidateOutputPlan(
    { db: options.dbPath ?? DEFAULT_TEXTBOOK_DB },
    protectedDatabaseFiles(DEFAULT_WEIMINGZI_CORPUS_DB, DEFAULT_MAIN_DB, DEFAULT_EVAL_DB, DEFAULT_TEXTBOOK_CORPUS_DB),
  );
  if (!existsSync(db)) throw new Error(`教材库不存在：${db}（请先将教材写入教材 SFT 工作库）`);
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1)) {
    throw new Error("limit 必须是正整数");
  }
  const profile = parseTextbookProfile(options.profile);
  const concurrency = validateConcurrency(options.concurrency ?? 1);
  let innerClient: PiClient | undefined;
  const client: PiClient = options.client ?? {
    execute: (request) => (innerClient ??= createPiClient(readEngineConfig())).execute(request),
  };
  throwIfAborted(options.signal);
  const store = new TextbookStore(db);
  return { db, profile, concurrency, client, store, signal: combineSignals(options.signal, store.signal) };
}

function pickQuestionGroups(
  store: TextbookStore,
  entries: ReadonlyArray<{ record: TextbookBookRecord; book: TextbookBook }>,
  profile: TextbookProfile,
  limit: number,
  random: () => number,
  signal?: AbortSignal,
): QuestionGroup[] {
  const candidates: Record<TextbookScope, QuestionGroup[]> = { single: [], cross: [] };
  for (const { record, book } of entries) {
    const indexes = book.chapters.map((chapter) => chapter.index).sort((a, b) => a - b);
    for (const [position, index] of indexes.entries()) {
      throwIfAborted(signal);
      candidates.single.push({ record, book, chapterIndexes: [index] });
      for (let other = position + 1; other < indexes.length; other++) {
        candidates.cross.push({ record, book, chapterIndexes: [index, indexes[other]] });
      }
      if (position + 2 < indexes.length) {
        candidates.cross.push({ record, book, chapterIndexes: indexes.slice(position, position + 3) });
      }
    }
  }
  shuffleInPlace(candidates.single, random);
  shuffleInPlace(candidates.cross, random);

  function nextPending(scope: TextbookScope): QuestionGroup | undefined {
    while (candidates[scope].length > 0) {
      throwIfAborted(signal);
      const group = candidates[scope].pop()!;
      if (!store.hasQuestionGroup(group.record, profile, group.chapterIndexes)) return group;
    }
  }

  const selected: QuestionGroup[] = [];
  while (selected.length < limit) {
    const scope = drawTextbookQuestionScope(random);
    const group = nextPending(scope) ?? nextPending(scope === "cross" ? "single" : "cross");
    if (!group) break;
    selected.push(group);
  }
  return selected;
}

function trackModelFailure(error: unknown, totals: StageProgress, signal: AbortSignal): void {
  throwIfAborted(signal);
  if (!(error instanceof PublicError) || !error.code.startsWith("model_") ||
      error.httpStatus === 401 || error.httpStatus === 403) throw error;
  totals.failed++;
  totals.errors[error.code] = (totals.errors[error.code] ?? 0) + 1;
}

export async function runTextbookQuestionsWorkflow(options: StageOptions & {
  bookId?: string;
  random?: () => number;
} = {}): Promise<StageProgress & { db: string; profile: TextbookProfile; saved: number; skipped: number }> {
  const { db, profile, concurrency, client, store, signal } = openStage(options);
  try {
    const entries = store.listActiveBooks(options.bookId, true);
    if (options.bookId !== undefined && entries.length === 0) {
      throw new Error(`教材库中未找到已入库 OCR 正文的可用教材 ${options.bookId}`);
    }
    const totals = { db, profile, attempted: 0, saved: 0, skipped: 0, failed: 0, errors: {} };
    const random = options.random ?? Math.random;
    const groups = pickQuestionGroups(store, entries, profile, options.limit ?? DEFAULT_TEXTBOOK_QUESTIONS_LIMIT, random, signal);
    if (groups.length === 0) return totals;
    const [role, skill] = await Promise.all([
      loadTextbookQuestionRole(options.promptsDir),
      loadTextbookSkill("question-design"),
    ]);
    await runConcurrentPool(groups, concurrency, async ({ record, book, chapterIndexes }, _index, workerSignal) => {
      totals.attempted++;
      let question;
      try {
        question = await generateTextbookQuestion({ role, skill, client, profile, book, chapterIndexes, random, signal: workerSignal });
      } catch (error) {
        trackModelFailure(error, totals, workerSignal);
        return;
      }
      throwIfAborted(workerSignal);
      if (question && store.saveQuestion(record, { profile, chapterIndexes, ...question })) totals.saved++;
      else totals.skipped++;
    }, { signal });
    return totals;
  } finally {
    store.close();
  }
}

export async function runTextbookDialogueWorkflow(options: StageOptions & {
  onlyUnjudged?: boolean;
} = {}): Promise<StageProgress & { db: string; profile: TextbookProfile; passed: number; dropped: number }> {
  const { db, profile, concurrency, client, store, signal } = openStage(options);
  try {
    const questions = store.listQuestions(profile, { onlyUnjudged: options.onlyUnjudged, limit: options.limit });
    const totals = { db, profile, attempted: 0, passed: 0, dropped: 0, failed: 0, errors: {} };
    await runConcurrentPool(questions, concurrency, async (saved, _index, workerSignal) => {
      const book = store.loadQuestionBook(saved);
      totals.attempted++;
      let result;
      try {
        result = await runTextbookQuestionDialogue({
          book,
          chapterIndexes: saved.chapterIndexes,
          question: saved.question,
          quantitative: saved.quantitative,
          client,
          promptsDir: options.promptsDir,
          signal: workerSignal,
        });
      } catch (error) {
        trackModelFailure(error, totals, workerSignal);
        return;
      }
      throwIfAborted(workerSignal);
      store.saveQuestionReview(saved, result);
      if (result.status === "pass") totals.passed++;
      else totals.dropped++;
    }, { signal });
    return totals;
  } finally {
    store.close();
  }
}
