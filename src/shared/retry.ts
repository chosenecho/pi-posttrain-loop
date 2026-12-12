import { setTimeout as delay } from "node:timers/promises";
import { rethrowIfAborted, throwIfAborted } from "./cancellation.js";
import { retryMeter } from "./usage.js";
import { PublicError } from "./public-error.js";

export const DEFAULT_CALL_MAX_ATTEMPTS = 3;
export const DEFAULT_CALL_RETRY_DELAY_MS = 3000;
export const DEFAULT_RETRY_MAX_DELAY_MS = 60_000;

export function validateCallMaxAttempts(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 10) {
    throw new Error("callMaxAttempts 必须是 1–10 的整数");
  }
  return value;
}

export function validateCallRetryDelayMs(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 60_000) {
    throw new Error("callRetryDelayMs 必须是 0–60000 的整数（毫秒）");
  }
  return value;
}

export function resolveCallRetry(options: { callMaxAttempts?: number; callRetryDelayMs?: number }) {
  return {
    maxAttempts: validateCallMaxAttempts(options.callMaxAttempts ?? DEFAULT_CALL_MAX_ATTEMPTS),
    delayMs: validateCallRetryDelayMs(options.callRetryDelayMs ?? DEFAULT_CALL_RETRY_DELAY_MS),
  };
}

export function computeRetryDelayMs(
  baseDelayMs: number,
  attempt: number,
  options: {
    backoff?: boolean;
    jitter?: boolean;
    maxDelayMs?: number;
    httpStatus?: number;
    random?: () => number;
  } = {},
): number {
  const base = validateCallRetryDelayMs(baseDelayMs);
  if (base === 0) return 0;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const backoff = options.backoff ?? true;
  const jitter = options.jitter ?? true;
  const multiplier = backoff ? 2 ** Math.max(0, attempt - 1) : 1;
  const statusFactor = options.httpStatus === 429 ? 2 : 1;
  const raw = Math.min(maxDelayMs, base * multiplier * statusFactor);
  if (!jitter) return raw;
  const rand = options.random ?? Math.random;
  // Spread retries across [0.75x, 1.25x] around the target backoff to avoid synchronized retry storms.
  const clampedRand = Math.min(1, Math.max(0, rand()));
  return Math.min(maxDelayMs, Math.max(1, Math.round(raw * (0.75 + 0.5 * clampedRand))));
}

export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  if (ms <= 0) return;
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    throwIfAborted(signal);
    throw error;
  }
}

export async function runWithRetry<T>(options: {
  maxAttempts: number;
  delayMs: number;
  signal?: AbortSignal;
  backoff?: boolean;
  jitter?: boolean;
  maxDelayMs?: number;
  random?: () => number;
  /** Numeric database references only. Never include prompt or provider text. */
  usageRef?: readonly number[];
  run: (attempt: number, signal?: AbortSignal) => Promise<T>;
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  onRetry?: (attempt: number, maxAttempts: number, error: unknown, nextDelayMs: number) => void;
}): Promise<T> {
  const maxAttempts = validateCallMaxAttempts(options.maxAttempts);
  const delayMs = validateCallRetryDelayMs(options.delayMs);
  let lastError: unknown;
  const meter = retryMeter(options.usageRef);
  let backoffMs = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      throwIfAborted(options.signal);
      const run = () => options.run(attempt, options.signal);
      const result = await (meter ? meter(attempt, backoffMs, run) : run());
      throwIfAborted(options.signal);
      return result;
    } catch (error) {
      rethrowIfAborted(error, options.signal);
      lastError = error;
      const canRetry = attempt < maxAttempts && (options.shouldRetry ? options.shouldRetry(error, attempt) : true);
      if (!canRetry) {
        throw error;
      }
      const httpStatus = error instanceof PublicError ? error.httpStatus : undefined;
      const nextDelayMs = computeRetryDelayMs(delayMs, attempt, {
        backoff: options.backoff,
        jitter: options.jitter,
        maxDelayMs: options.maxDelayMs,
        httpStatus,
        random: options.random,
      });
      options.onRetry?.(attempt, maxAttempts, error, nextDelayMs);
      await sleep(nextDelayMs, options.signal);
      backoffMs = nextDelayMs;
    }
  }

  throw lastError;
}
