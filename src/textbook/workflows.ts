import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  createPiClient,
  readEngineConfig,
  sanitizeEngineConfig,
  type EngineConfig,
  type PiClient,
} from "../engine/index.js";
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
import { PublicError, publicErrorMessage } from "../shared/public-error.js";
import { validateConcurrency, validateMaxTurns } from "../shared/schema.js";
import { loadTextbookRoles } from "./assets.js";
import {
  runTextbookDialogue,
  type TextbookDialogueCheckpoint,
  type TextbookProgressEvent,
} from "./dialogue.js";
import type { TextbookBook } from "./safety.js";
import {
  TEXTBOOK_PROFILES,
  TextbookDuplicateQuestionError,
  TextbookStore,
  type TextbookBookRecord,
  type TextbookStatusSummary,
} from "./store.js";

export type ScopeSelection = "single" | "cross" | "both";

/** Interleave the two views for small pilots, then cover the remaining non-adjacent pairs. */
function* chapterGroups(book: TextbookBook, scope: ScopeSelection) {
  const ids = book.chapters.map((chapter) => chapter.index);
  for (let i = 0; i < ids.length; i++) {
    if (scope !== "cross") yield [ids[i]];
    if (scope !== "single" && i + 1 < ids.length) yield [ids[i], ids[i + 1]];
    if (scope !== "single" && i + 2 < ids.length) yield ids.slice(i, i + 3);
  }
  if (scope !== "single") {
    for (let distance = 2; distance < ids.length; distance++) {
      for (let i = 0; i + distance < ids.length; i++) yield [ids[i], ids[i + distance]];
    }
  }
}

export interface TextbookBatchSummary {
  attempted: number;
  passed: number;
  dropped: number;
  failed?: number;
}

export async function generateTextbookBatch(
  store: TextbookStore,
  entries: ReadonlyArray<{ record: TextbookBookRecord; book: TextbookBook }>,
  options: {
    client: PiClient;
    promptsDir?: string;
    runIdentity?: () => string;
    callMaxAttempts?: number;
    maxStageMs?: number;
    onProgress?: (event: TextbookProgressEvent) => void;
    scope: ScopeSelection;
    bookId?: string;
    maxTurns: number;
    limit: number;
    concurrency?: number;
    signal?: AbortSignal;
  },
): Promise<TextbookBatchSummary> {
  const concurrency = validateConcurrency(options.concurrency ?? 1);
  const maxTurns = validateMaxTurns(options.maxTurns);
  const roles = await loadTextbookRoles(options.promptsDir);
  const poolSignal = combineSignals(options.signal, store.signal);
  const totals: TextbookBatchSummary = { attempted: 0, passed: 0, dropped: 0 };

  for (const [bookIndex, { record, book }] of entries.entries()) {
    if (options.bookId && record.bookId !== options.bookId) continue;
    const groups = [...chapterGroups(book, options.scope)];
    await runConcurrentPool(groups, concurrency, async (chapterIndexes, _index, signal) => {
      throwIfAborted(signal);
      if (totals.attempted >= options.limit) return;
      const claim = store.claimTask(record, chapterIndexes, "ledger-v1");
      if (!claim) return;
      totals.attempted++;
      let result;
      let receivedOutput = false;
      let clientFailed = false;
      let checkpointFailed = false;
      try {
        let checkpoint: TextbookDialogueCheckpoint | undefined;
        try {
          checkpoint = store.loadCheckpoint(claim) as TextbookDialogueCheckpoint | undefined;
        } catch (error) { checkpointFailed = true; throw error; }
        const trackedClient: PiClient = {
          async execute(request) {
            try {
              const response = await options.client.execute(request);
              receivedOutput = true;
              return response;
            } catch (error) {
              clientFailed = true;
              throw error;
            }
          },
        };
        result = await runTextbookDialogue({
          book,
          chapterIndexes,
          scope: chapterIndexes.length === 1 ? "single" : "cross",
          boundRoles: roles,
          runIdentity: options.runIdentity?.(),
          usageRef: [bookIndex, ...chapterIndexes],
          checkpoint,
          onCheckpoint: (state) => {
            try { store.saveCheckpoint(claim, state); }
            catch (error) { checkpointFailed = true; throw error; }
          },
          client: trackedClient,
          callMaxAttempts: options.callMaxAttempts,
          maxStageMs: options.maxStageMs,
          onProgress: options.onProgress,
          maxTurns,
          signal,
        });
      } catch (error) {
        const modelError = checkpointFailed ? undefined : error instanceof PublicError && error.code.startsWith("model_") &&
          error.httpStatus !== 401 && error.httpStatus !== 403
          ? error
          : !clientFailed && receivedOutput && error instanceof Error && error.constructor === Error
            ? new PublicError("model_output_invalid") : undefined;
        store.failTask(claim, "generation_failed", modelError
          ? { code: modelError.code, message: publicErrorMessage(modelError),
            ...(modelError.httpStatus === undefined ? {} : { httpStatus: modelError.httpStatus }),
            ...(modelError.stopReason === undefined ? {} : { stopReason: modelError.stopReason }) } : undefined);
        throwIfAborted(signal);
        if (!modelError) throw error;
        totals.failed = (totals.failed ?? 0) + 1;
        return;
      }
      throwIfAborted(signal);
      if (result.status === "drop") {
        store.skipTask(claim, result.reason ?? "judge_drop", result.audit);
        totals.dropped++;
      } else {
        try {
          store.completeTask(claim, result.messages, result.audit);
          totals.passed++;
        } catch (error) {
          if (!(error instanceof TextbookDuplicateQuestionError)) throw error;
          store.skipTask(claim, "duplicate_question", result.audit);
          totals.dropped++;
        }
      }
    }, { signal: poolSignal });
    if (totals.attempted >= options.limit) break;
  }
  return totals;
}

/** Read-only status inspection over `textbook.sqlite`. */
export function getTextbookStatus(options: { dbPath?: string } = {}): TextbookStatusSummary & { db: string; profiles: ReturnType<TextbookStore["listProfiles"]> } {
  const dbPath = resolve(options.dbPath ?? DEFAULT_TEXTBOOK_DB);
  if (!existsSync(dbPath)) {
    return {
      db: dbPath,
      totalBooks: 0,
      activeBooks: 0,
      totalTasks: 0,
      completedTasks: 0,
      skippedTasks: 0,
      failedTasks: 0,
      runningTasks: 0,
      books: [],
      profiles: TEXTBOOK_PROFILES.map((profile) => ({ profile, total: 0, unjudged: 0, passed: 0, dropped: 0 })),
    };
  }
  const store = new TextbookStore(dbPath, { readOnly: true });
  try {
    return {
      db: dbPath,
      ...store.getStatusSummary(),
      profiles: store.listProfiles(),
    };
  } finally {
    store.close();
  }
}

export interface RunTextbookWorkflowOptions {
  dbPath?: string;
  scope?: ScopeSelection;
  bookId?: string;
  maxTurns?: number;
  limit?: number;
  concurrency?: number;
  promptsDir?: string;
  callMaxAttempts?: number;
  maxStageMs?: number;
  client?: PiClient;
  signal?: AbortSignal;
  onProgress?: (event: TextbookProgressEvent) => void;
}

export async function runTextbookWorkflow(options: RunTextbookWorkflowOptions = {}): Promise<TextbookBatchSummary & { db: string }> {
  const protectedDbs = protectedDatabaseFiles(DEFAULT_WEIMINGZI_CORPUS_DB, DEFAULT_MAIN_DB, DEFAULT_EVAL_DB, DEFAULT_TEXTBOOK_CORPUS_DB);
  const { db } = resolveAndValidateOutputPlan({ db: options.dbPath ?? DEFAULT_TEXTBOOK_DB }, protectedDbs);
  if (!existsSync(db)) {
    throw new Error(`教材库不存在：${db}（请先通过语料接入将教材书目写入 textbook.sqlite）`);
  }
  const scope = options.scope ?? "both";
  const maxTurns = validateMaxTurns(options.maxTurns ?? 3);
  const concurrency = validateConcurrency(options.concurrency ?? 1);
  const limit = options.limit ?? 2;

  const store = new TextbookStore(db);
  try {
    const entries = store.listActiveBooks(options.bookId);
    if (options.bookId !== undefined && entries.length === 0) {
      throw new Error(`教材库中未找到可用教材 ${options.bookId}`);
    }
    if (entries.length === 0) {
      return { db, attempted: 0, passed: 0, dropped: 0 };
    }

    let innerClient: PiClient | undefined;
    let config: EngineConfig | undefined;
    const getConfig = () => config ??= readEngineConfig();
    const client: PiClient = options.client ?? {
      execute: (request) => {
        innerClient ??= createPiClient(getConfig());
        return innerClient.execute(request);
      },
    };

    const summary = await generateTextbookBatch(store, entries, {
      bookId: options.bookId,
      scope,
      maxTurns,
      limit,
      concurrency,
      promptsDir: options.promptsDir,
      client,
      callMaxAttempts: options.callMaxAttempts ?? 2,
      maxStageMs: options.maxStageMs ?? 120_000,
      onProgress: options.onProgress,
      runIdentity: () => options.client ? "injected-client" : JSON.stringify(sanitizeEngineConfig(getConfig())),
      signal: options.signal,
    });
    return { db, ...summary };
  } finally {
    store.close();
  }
}

export function exportTextbookWorkflow(options: { dbPath?: string; outPath: string }): { db: string; out: string; exported: number } {
  const protectedDbs = protectedDatabaseFiles(DEFAULT_WEIMINGZI_CORPUS_DB, DEFAULT_MAIN_DB, DEFAULT_EVAL_DB, DEFAULT_TEXTBOOK_CORPUS_DB);
  const { db } = resolveAndValidateOutputPlan({ db: options.dbPath ?? DEFAULT_TEXTBOOK_DB }, protectedDbs);
  const { out } = resolveAndValidateOutputPlan({ out: options.outPath }, [...protectedDbs, ...protectedDatabaseFiles(db, DEFAULT_TEXTBOOK_DB)]);
  if (!existsSync(db)) {
    throw new Error(`教材库不存在：${db}（请先准备材料，再运行 textbook questions 和 textbook dialogue）`);
  }
  const store = new TextbookStore(db, { readOnly: true });
  try {
    const exported = store.exportJsonl(out);
    return { db, out, exported };
  } finally {
    store.close();
  }
}
