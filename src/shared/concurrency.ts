import { setTimeout as delay } from "node:timers/promises";
import { throwIfAborted } from "./cancellation.js";
import { PublicError } from "./public-error.js";

/**
 * Shared concurrency pool, per-key warmup gate, and per-endpoint request pacer for LLM pipelines.
 * Keeps prefix-cache warmup serialized for the first call per key and prevents burst request storms.
 */

export const DEFAULT_REQUEST_MIN_INTERVAL_MS = 10;
export const MAX_REQUEST_MIN_INTERVAL_MS = 60_000;
const MAX_SHARED_PACERS = 256;

export function validateRequestMinIntervalMs(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_REQUEST_MIN_INTERVAL_MS) {
    throw new Error(`minIntervalMs 必须是 0–${MAX_REQUEST_MIN_INTERVAL_MS} 的整数（毫秒）`);
  }
  return value;
}

/** Parse HTTP Retry-After (seconds or HTTP-date) clamped to [0, MAX_REQUEST_MIN_INTERVAL_MS]. */
export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(MAX_REQUEST_MIN_INTERVAL_MS, Math.ceil(seconds * 1000));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isNaN(parsedDate)) return undefined;
  return Math.min(MAX_REQUEST_MIN_INTERVAL_MS, Math.max(0, Math.ceil(parsedDate - nowMs)));
}

export interface RequestPacer {
  /** Wait in FIFO order until a dispatch slot is available, respecting cooldowns and cancellation. */
  acquire(minIntervalMs: number, signal?: AbortSignal): Promise<void>;
  /** Push back pending and future dispatches for at least `delayMs` (e.g. after HTTP 429). */
  cooldown(delayMs: number): void;
}

interface PacerWaiter {
  minIntervalMs: number;
  resolve: () => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
  settled: boolean;
}

/**
 * Serializes outgoing request start times so concurrent workers and warmup-gate releases
 * ramp smoothly instead of firing a thundering herd in the same event-loop tick.
 */
export function createRequestPacer(options: {
  now?: () => number;
  maxCooldownMs?: number;
} = {}): RequestPacer {
  const getNow = options.now ?? (() => performance.now());
  const maxCooldownMs = options.maxCooldownMs ?? MAX_REQUEST_MIN_INTERVAL_MS;
  let lastDispatchedAt = Number.NEGATIVE_INFINITY;
  let cooldownUntil = Number.NEGATIVE_INFINITY;
  const queue: PacerWaiter[] = [];
  let activeTimer: ReturnType<typeof setTimeout> | undefined;
  let activeWaiter: PacerWaiter | undefined;

  const clearTimer = () => {
    if (activeTimer !== undefined) {
      clearTimeout(activeTimer);
      activeTimer = undefined;
    }
    activeWaiter = undefined;
  };

  const computeTargetAt = (minIntervalMs: number): number => {
    const gapTarget = minIntervalMs > 0 ? lastDispatchedAt + minIntervalMs : Number.NEGATIVE_INFINITY;
    return Math.max(gapTarget, cooldownUntil);
  };

  const pump = () => {
    if (activeTimer !== undefined) return;
    while (queue.length > 0) {
      const head = queue[0]!;
      if (head.settled) {
        queue.shift();
        continue;
      }
      const now = getNow();
      const waitMs = computeTargetAt(head.minIntervalMs) - now;
      if (waitMs <= 0) {
        queue.shift();
        head.settled = true;
        head.cleanup();
        lastDispatchedAt = now;
        head.resolve();
        continue;
      }
      activeWaiter = head;
      activeTimer = setTimeout(() => {
        activeTimer = undefined;
        activeWaiter = undefined;
        pump();
      }, Math.ceil(waitMs));
      return;
    }
  };

  return {
    async acquire(rawMinIntervalMs: number, signal?: AbortSignal): Promise<void> {
      const minIntervalMs = validateRequestMinIntervalMs(rawMinIntervalMs);
      throwIfAborted(signal);
      if (queue.length === 0 && activeTimer === undefined) {
        const now = getNow();
        if (computeTargetAt(minIntervalMs) <= now) {
          lastDispatchedAt = now;
          return;
        }
      }
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          waiter.cleanup();
          const idx = queue.indexOf(waiter);
          if (idx >= 0) queue.splice(idx, 1);
          if (activeWaiter === waiter) {
            clearTimer();
            pump();
          }
          try { throwIfAborted(signal); } catch (error) { reject(error); }
        };
        const waiter: PacerWaiter = {
          minIntervalMs,
          resolve,
          reject,
          cleanup: () => signal?.removeEventListener("abort", onAbort),
          settled: false,
        };
        queue.push(waiter);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        pump();
      });
    },

    cooldown(delayMs: number): void {
      if (!Number.isFinite(delayMs) || delayMs <= 0) return;
      const bounded = Math.min(maxCooldownMs, Math.ceil(delayMs));
      const until = getNow() + bounded;
      if (until > cooldownUntil) {
        cooldownUntil = until;
        if (activeTimer !== undefined) {
          clearTimer();
          pump();
        }
      }
    },
  };
}

interface SharedPacerEntry {
  pacer: RequestPacer;
  lastUsedAt: number;
}

const sharedPacers = new Map<string, SharedPacerEntry>();

/** Returns a process-wide RequestPacer shared by all runners targeting the same normalized API root. */
export function getSharedRequestPacer(endpointKey: string): RequestPacer {
  const normalized = endpointKey.trim().replace(/\/+$/, "");
  const now = performance.now();
  const existing = sharedPacers.get(normalized);
  if (existing) {
    existing.lastUsedAt = now;
    return existing.pacer;
  }
  if (sharedPacers.size >= MAX_SHARED_PACERS) {
    let oldestKey: string | undefined;
    let oldestTime = Number.POSITIVE_INFINITY;
    for (const [key, entry] of sharedPacers) {
      if (entry.lastUsedAt < oldestTime) {
        oldestTime = entry.lastUsedAt;
        oldestKey = key;
      }
    }
    if (oldestKey !== undefined) sharedPacers.delete(oldestKey);
  }
  const pacer = createRequestPacer();
  sharedPacers.set(normalized, { pacer, lastUsedAt: now });
  return pacer;
}

export interface WarmupGate {
  run<T>(key: string, enabled: boolean, fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

/**
 * Serializes only the first concurrent call for a given `key` so upstream KV prefix
 * caches get populated once before remaining workers fan out in parallel.
 */
export function createWarmupGate(): WarmupGate {
  const gates = new Map<string, Promise<void>>();
  return {
    async run<T>(key: string, enabled: boolean, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      throwIfAborted(signal);
      if (!enabled) return fn();
      const existing = gates.get(key);
      if (existing) {
        await waitForWarmup(existing, signal);
        throwIfAborted(signal);
        return fn();
      }
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      gates.set(key, gate);
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}

/** Cancels only this waiter; the owner remains awaited by its own pool worker. */
async function waitForWarmup(gate: Promise<void>, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      try { throwIfAborted(signal); } catch (error) { reject(error); }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    void gate.then(() => { cleanup(); resolve(); }, (error) => { cleanup(); reject(error); });
  });
}

async function waitStagger(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  if (ms <= 0) return;
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    throwIfAborted(signal);
    throw error;
  }
}

/**
 * Interleaves items across distinct group keys in round-robin order so concurrent workers
 * spread across different WarmupGate keys at startup instead of piling onto the same key,
 * while preserving relative order within each group.
 * When `weightOf` is provided, groups are ordered by descending max item weight (LPT) to
 * launch long-tail work first.
 */
export function interleaveByKey<T>(
  items: readonly T[],
  keyOf: (item: T) => string | number,
  options: { weightOf?: (item: T) => number } = {},
): T[] {
  if (items.length <= 1) return [...items];
  const groups = new Map<string | number, { items: T[]; maxWeight: number; firstIndex: number }>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const key = keyOf(item);
    const weight = options.weightOf ? options.weightOf(item) : 0;
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(item);
      if (weight > existing.maxWeight) existing.maxWeight = weight;
    } else {
      groups.set(key, { items: [item], maxWeight: weight, firstIndex: i });
    }
  }
  const orderedGroups = [...groups.values()];
  if (options.weightOf) {
    orderedGroups.sort((a, b) => b.maxWeight - a.maxWeight || a.firstIndex - b.firstIndex);
  }
  const out: T[] = [];
  let round = 0;
  while (out.length < items.length) {
    for (const group of orderedGroups) {
      if (round < group.items.length) {
        out.push(group.items[round]!);
      }
    }
    round++;
  }
  return out;
}

/**
 * Unhandled worker errors are fatal: stop dispatch, abort peers, then await their real cleanup.
 * A worker handles an item-local failure by recording it and returning normally.
 * Cooperative cancellation is required; an ignoring worker keeps this promise pending.
 */
export async function runConcurrentPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number, signal: AbortSignal) => Promise<void>,
  options: { signal?: AbortSignal; staggerMs?: number; onSecondaryError?: (error: unknown) => void } = {},
): Promise<void> {
  throwIfAborted(options.signal);
  const staggerMs = validateRequestMinIntervalMs(options.staggerMs ?? 0);
  if (items.length === 0) return;
  const controller = new AbortController();
  let failed = false;
  let primary: unknown;
  const secondary: unknown[] = [];
  const stop = (error: unknown) => {
    if (failed) { secondary.push(error); return; }
    failed = true;
    primary = error;
    controller.abort(new PublicError("operation_aborted"));
  };
  const onAbort = () => {
    try { throwIfAborted(options.signal); } catch (error) { stop(error); }
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const workerCount = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  let cursor = 0;
  async function next(workerIndex: number): Promise<void> {
    if (staggerMs > 0 && workerIndex > 0) {
      try {
        await waitStagger(workerIndex * staggerMs, controller.signal);
      } catch (error) {
        if (!failed) stop(error);
        return;
      }
    }
    while (!failed) {
      const idx = cursor++;
      if (idx >= items.length) return;
      try { await worker(items[idx]!, idx, controller.signal); }
      catch (error) { stop(error); return; }
    }
  }
  try {
    await Promise.allSettled(Array.from({ length: workerCount }, (_, workerIndex) => next(workerIndex)));
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }
  // Diagnostics happen only after drain so a reporting failure cannot skip cleanup.
  for (const error of secondary) {
    try { options.onSecondaryError?.(error); } catch { /* Preserve the primary failure. */ }
  }
  if (failed) throw primary;
}
