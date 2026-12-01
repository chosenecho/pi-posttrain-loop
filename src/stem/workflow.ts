import { throwIfAborted } from "../shared/cancellation.js";
import { runConcurrentPool } from "../shared/concurrency.js";
import { PublicError, publicErrorMessage } from "../shared/public-error.js";
import { validateConcurrency } from "../shared/schema.js";
import type { StemBook } from "./corpus.js";
import { runStemDialogue, type StemDialogueCheckpoint, type StemRoleRunner } from "./dialogue.js";
import { StemDuplicateQuestionError, type StemStore } from "./store.js";

export type ScopeSelection = "single" | "cross" | "both";

/** Interleave the two views for small pilots, then cover the remaining non-adjacent pairs. */
function* chapterGroups(book: StemBook, scope: ScopeSelection) {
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

export async function generateStemBatch(store: StemStore, books: StemBook[], options: {
  runRole: StemRoleRunner; runIdentity?: () => string;
  scope: ScopeSelection; split: "train" | "dpo"; bookId?: string; maxTurns: number; limit: number; concurrency?: number;
}) {
  const concurrency = validateConcurrency(options.concurrency ?? 1);
  const registered = store.syncCorpus(books);
  const totals: { attempted: number; passed: number; dropped: number; failed?: number } = { attempted: 0, passed: 0, dropped: 0 };
  const byId = new Map(books.map((book) => [book.bookId, book]));
  for (const source of registered) {
    if (options.bookId && source.bookId !== options.bookId) continue;
    if (source.split !== options.split) {
      if (options.bookId) throw new Error(`教材 ${source.bookId} 属于 ${source.split} 分区，当前只生成 ${options.split}`);
      continue;
    }
    const book = byId.get(source.bookId)!;
    const groups = [...chapterGroups(book, options.scope)];
    await runConcurrentPool(groups, concurrency, async (chapterIndexes, _index, signal) => {
      throwIfAborted(signal);
      if (totals.attempted >= options.limit) return;
      const claim = store.claimTask(source, chapterIndexes, "ledger-v1");
      if (!claim) return;
      totals.attempted++;
      let result;
      let receivedOutput = false;
      let runnerFailed = false;
      let checkpointFailed = false;
      try {
        let checkpoint: StemDialogueCheckpoint | undefined;
        try {
          checkpoint = store.loadCheckpoint(claim) as StemDialogueCheckpoint | undefined;
        } catch (error) { checkpointFailed = true; throw error; }
        result = await runStemDialogue({
          book, chapterIndexes, scope: chapterIndexes.length === 1 ? "single" : "cross",
          runIdentity: options.runIdentity?.(),
          checkpoint,
          onCheckpoint: state => {
            try { store.saveCheckpoint(claim, state); }
            catch (error) { checkpointFailed = true; throw error; }
          },
          runRole: async request => {
            try {
              const response = await options.runRole(request);
              receivedOutput = true;
              return response;
            } catch (error) {
              runnerFailed = true;
              throw error;
            }
          }, maxTurns: options.maxTurns, signal,
        });
      } catch (error) {
        // Cancellation and infrastructure/configuration failures still stop the pool.
        // Plain Errors raised after a response are the dialogue's schema validators;
        // never classify a runner's arbitrary exception as malformed model output.
        const modelError = checkpointFailed ? undefined : error instanceof PublicError && error.code.startsWith("model_") &&
          error.httpStatus !== 401 && error.httpStatus !== 403
          ? error
          : !runnerFailed && receivedOutput && error instanceof Error && error.constructor === Error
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
          if (!(error instanceof StemDuplicateQuestionError)) throw error;
          store.skipTask(claim, "duplicate_question", result.audit);
          totals.dropped++;
        }
      }
    }, { signal: store.signal });
    if (totals.attempted >= options.limit) break;
  }
  return totals;
}
