import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
export interface RequestUsage {
  request: number;
  startMs: number;
  ref?: readonly number[];
  role: string;
  modelHash: string;
  call: string;
  attempt: number;
  round: number;
  kind: "initial" | "tool" | "continuation";
  queueMs: number;
  backoffMs: number;
  networkMs: number;
  status?: number;
  tokens?: Tokens;
  cacheReported?: boolean;
}

type Sink = (event: RequestUsage) => void;
const context = new AsyncLocalStorage<{
  emit: Sink;
  origin: number;
  ref?: readonly number[];
  next: () => number;
  call?: string;
  attempt: number;
  backoffMs: number;
}>();

/** Scope counters to one run. No raw inputs, endpoint, headers, responses or error strings. */
export function withUsage<T>(emit: Sink, run: () => T): T {
  let sequence = 0;
  return context.run({ emit, origin: performance.now(), next: () => ++sequence, attempt: 1, backoffMs: 0 }, run);
}

/** Keep a surrounding CLI usage ledger when a workflow also owns a batch ledger. */
export function withBatchUsage<T>(emit: Sink, run: () => T): T {
  const parent = context.getStore();
  const offset = parent ? performance.now() - parent.origin : 0;
  return withUsage(row => {
    if (parent) parent.emit({ ...row, request: parent.next(), startMs: row.startMs + offset });
    emit(row);
  }, run);
}

export function retryMeter(ref?: readonly number[]) {
  const parent = context.getStore();
  if (!parent) return;
  const call = randomUUID();
  return <T>(attempt: number, backoffMs: number, run: () => T) =>
    context.run({ ...parent, call, attempt, backoffMs, ref: ref?.every(Number.isSafeInteger) ? ref : undefined }, run);
}

export function beginRequest(
  role: string,
  model: string,
  queueMs: number,
  round = 1,
  kind: RequestUsage["kind"] = "initial",
) {
  const ctx = context.getStore();
  if (!ctx) return;
  const start = performance.now();
  const request = ctx.next();
  let done = false;
  return (status?: number, usage?: unknown, cacheReported?: boolean) => {
    if (done) return;
    done = true;
    const tokens = normalizeTokens(usage);
    if (cacheReported === undefined && usage && typeof usage === "object" && !("input" in usage))
      cacheReported = Number.isSafeInteger(rawCacheRead(usage as Record<string, unknown>));
    try {
      ctx.emit({
        request,
        startMs: start - ctx.origin,
        ref: ctx.ref,
        role: /^[a-z][a-z0-9_.-]{0,63}$/i.test(role) ? role : "unknown",
        modelHash: createHash("sha256").update(model).digest("hex"),
        call: ctx.call ?? String(request),
        attempt: ctx.attempt,
        round,
        kind,
        queueMs,
        backoffMs: round === 1 ? ctx.backoffMs : 0,
        networkMs: performance.now() - start,
        status,
        tokens,
        ...(cacheReported === undefined ? {} : { cacheReported }),
      });
    } catch {
      /* An observational sink must never replay a billable call. */
    }
  };
}

export function rawCacheRead(u: Record<string, unknown>) {
  const details = u.prompt_tokens_details as { cached_tokens?: number } | undefined;
  return details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens;
}

/** Pi reports exclusive input, OpenAI includes cached reads in prompt_tokens.
 * Reasoning tokens already belong to completion_tokens. Unknown is never zero. */
export function normalizeTokens(raw: unknown): Tokens | undefined {
  if (!raw || typeof raw !== "object") return;
  const u = raw as Record<string, unknown>;
  const pi = "input" in u;
  const cacheRead = (pi ? u.cacheRead : rawCacheRead(u)) ?? 0;
  const cacheWrite = u.cacheWrite ?? 0;
  const input = pi ? u.input : u.prompt_tokens;
  const output = pi ? u.output : u.completion_tokens;
  if (![input, output, cacheRead, cacheWrite].every((v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0))
    return;
  const tokens = {
    input: Number(input) - (pi ? 0 : Number(cacheRead)),
    output: Number(output),
    cacheRead: Number(cacheRead),
    cacheWrite: Number(cacheWrite),
  };
  if (tokens.input < 0 || Object.values(tokens).every((v) => v === 0)) return;
  return tokens;
}

export function cacheSummary(rows: readonly RequestUsage[]) {
  let read = 0, input = 0, hits = 0, known = 0;
  for (const row of rows) {
    const t = row.tokens;
    if (!t || (!row.cacheReported && !t.cacheRead)) continue;
    known++;
    read += t.cacheRead;
    input += t.input + t.cacheRead + t.cacheWrite;
    if (t.cacheRead > 0) hits++;
  }
  return {
    hits, zero: known - hits, unknown: rows.length - known,
    coverage: rows.length ? known / rows.length : null,
    hitRate: input ? read / input : null,
  };
}

export function usageSummary(
  rows: RequestUsage[],
  accepted: number,
  elapsedMs: number,
  pricing?: { currency: string; version: string; perMillion: Record<string, Tokens> },
  delivered?: number,
) {
  const seen = new Set<number>();
  let estimated = 0,
    priced = 0,
    known = 0;
  const total: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const row of rows) {
    if (seen.has(row.request)) throw new Error("Duplicate request within run");
    seen.add(row.request);
    if (!row.tokens) continue;
    known++;
    const keys = Object.keys(total) as (keyof Tokens)[];
    for (const key of keys) total[key] += row.tokens[key];
    const rate = pricing?.perMillion[row.modelHash];
    if (!rate || !keys.every((k) => Number.isFinite(rate[k]) && rate[k] >= 0)) continue;
    priced++;
    for (const key of keys) estimated += row.tokens[key] * rate[key];
  }
  const cache = cacheSummary(rows);
  const cost = rows.length && !cache.unknown && priced === rows.length ? estimated / 1e6 : null;
  return {
    requests: rows.length,
    cache,
    known,
    priced,
    total,
    accepted,
    elapsedMs,
    currency: pricing?.currency,
    version: pricing?.version,
    estimatedCost: cost,
    ...(delivered === undefined ? {} : { delivered, costPerDelivered: delivered && cost !== null ? cost / delivered : null }),
    costPerAccepted: accepted > 0 && cost !== null ? cost / accepted : null,
    acceptedPerHour: elapsedMs > 0 ? (3600000 * accepted) / elapsedMs : null,
  };
}
