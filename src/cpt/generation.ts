import { callRole, type PiClient } from "../engine/index.js";
import { isOperationAborted, rethrowIfAborted, throwIfAborted } from "../shared/cancellation.js";
import type { CompiledRole } from "../shared/prompt-loader.js";
import { publicErrorMessage, toPublicError } from "../shared/public-error.js";
import { runWithRetry, type resolveCallRetry } from "../shared/retry.js";
import type { CptStore, StartCptModelCallInput } from "./store/index.js";

type CallRefs = Omit<StartCptModelCallInput, "runId" | "materialId"> &
  ({ materialId: number } | { sourceMaterialIds: readonly number[] });

// Every transport or parse retry gets its own audit row, including interrupted attempts.
export function createCptCaller(
  store: CptStore, runId: number, client: PiClient, retry: ReturnType<typeof resolveCallRetry>,
) {
  return function call<I, O>(
    role: CompiledRole<I, O>,
    input: I,
    refs: CallRefs,
    signal: AbortSignal,
  ): Promise<O> {
    const materialIds = "materialId" in refs ? [refs.materialId] : refs.sourceMaterialIds;
    return runWithRetry({
      ...retry,
      usageRef: [runId, ...materialIds],
      signal,
      run: async (_attempt, attemptSignal) => {
        const id = store.startModelCall({ runId, ...refs });
        try {
          const res = await callRole(client, role, input, { signal: attemptSignal });
          const parsed = role.parse(res.text, input);
          store.finishModelCall(id, "completed", res.text);
          return parsed;
        } catch (err) {
          const status = isOperationAborted(err) || attemptSignal?.aborted ? "interrupted" : "error";
          store.finishModelCall(id, status, null, publicErrorMessage(toPublicError(err)));
          throw err;
        }
      },
    });
  };
}

type Revision = { previousOutput: string; feedback: string };
type Counts = { passed: number; dropped: number; draftOnly: number; errors: number };

// The stored verdict remains "revise" if the judge exhausts the budget.
// Only the run summary counts that final outcome as dropped.
export async function runRevisions(
  counts: Counts,
  maxRevisions: number,
  signal: AbortSignal,
  generate: (rev: number, previous?: Revision) => Promise<Revision | "pass" | "drop" | "draft">,
): Promise<void> {
  let previous: Revision | undefined;
  try {
    for (let rev = 0; rev <= maxRevisions; rev++) {
      throwIfAborted(signal);
      const result = await generate(rev, previous);
      if (typeof result === "string") {
        if (result === "pass") counts.passed++;
        else if (result === "draft") counts.draftOnly++;
        else counts.dropped++;
        return;
      }
      previous = result;
    }
    counts.dropped++;
  } catch (err) {
    rethrowIfAborted(err, signal);
    counts.errors++;
  }
}
