import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_REQUEST_MIN_INTERVAL_MS,
  createRequestPacer,
  createWarmupGate,
  interleaveByKey,
  parseRetryAfterMs,
  runConcurrentPool,
} from "../src/shared/concurrency.js";
import { PublicError } from "../src/shared/public-error.js";
import { computeRetryDelayMs, runWithRetry } from "../src/shared/retry.js";

test("createRequestPacer serializes concurrent bursts in FIFO order with minimum dispatch spacing", async () => {
  const pacer = createRequestPacer();
  const minIntervalMs = 45;
  const order: number[] = [];
  const timestamps: number[] = [];

  await Promise.all(
    [0, 1, 2, 3].map(async (id) => {
      await pacer.acquire(minIntervalMs);
      order.push(id);
      timestamps.push(performance.now());
    }),
  );

  assert.deepEqual(order, [0, 1, 2, 3]);
  for (let i = 1; i < timestamps.length; i++) {
    const gap = timestamps[i]! - timestamps[i - 1]!;
    assert.ok(gap >= minIntervalMs - 10, `expected gap >= ${minIntervalMs - 10}ms, got ${gap.toFixed(1)}ms`);
  }
});

test("createRequestPacer drops aborted head and middle waiters without blocking peers", async () => {
  const pacer = createRequestPacer();
  const minIntervalMs = 60;

  // Consume immediate slot at t=0
  await pacer.acquire(minIntervalMs);

  const abortHead = new AbortController();
  const abortMiddle = new AbortController();
  const started = performance.now();

  const pHead = pacer.acquire(minIntervalMs, abortHead.signal);
  const pMiddle = pacer.acquire(minIntervalMs, abortMiddle.signal);
  const pTail = pacer.acquire(minIntervalMs).then(() => performance.now() - started);

  abortMiddle.abort();
  await assert.rejects(pMiddle, /operation_aborted/);

  abortHead.abort();
  await assert.rejects(pHead, /operation_aborted/);

  const tailElapsed = await pTail;
  // Tail only had to wait one interval after the initial dispatch, not three.
  assert.ok(tailElapsed >= minIntervalMs - 10, `tail dispatched too early: ${tailElapsed.toFixed(1)}ms`);
  assert.ok(tailElapsed < minIntervalMs * 2.5, `aborted waiters delayed tail: ${tailElapsed.toFixed(1)}ms`);
});

test("createRequestPacer cooldown pushes back pending waiters", async () => {
  const pacer = createRequestPacer();
  await pacer.acquire(20);
  const started = performance.now();
  const pending = pacer.acquire(20).then(() => performance.now() - started);
  pacer.cooldown(90);

  const elapsed = await pending;
  assert.ok(elapsed >= 75, `expected cooldown >= 75ms, got ${elapsed.toFixed(1)}ms`);
});

test("WarmupGate release paired with RequestPacer prevents post-warmup thundering herd", async () => {
  const gate = createWarmupGate();
  const pacer = createRequestPacer();
  const minIntervalMs = 40;
  const dispatches: number[] = [];

  await Promise.all(
    [0, 1, 2, 3].map((idx) =>
      gate.run("shared-key", true, async () => {
        await pacer.acquire(minIntervalMs);
        dispatches.push(performance.now());
        if (idx === 0) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }),
    ),
  );

  assert.equal(dispatches.length, 4);
  for (let i = 1; i < dispatches.length; i++) {
    const gap = dispatches[i]! - dispatches[i - 1]!;
    assert.ok(gap >= minIntervalMs - 10, `burst after warmup release: gap=${gap.toFixed(1)}ms`);
  }
});

test("runConcurrentPool staggerMs spreads worker startups", async () => {
  const startTimes: number[] = [];
  await runConcurrentPool(
    [0, 1, 2],
    3,
    async () => {
      startTimes.push(performance.now());
      await new Promise((resolve) => setTimeout(resolve, 120));
    },
    { staggerMs: 40 },
  );

  assert.equal(startTimes.length, 3);
  assert.ok(startTimes[1]! - startTimes[0]! >= 25);
  assert.ok(startTimes[2]! - startTimes[1]! >= 25);
});

test("parseRetryAfterMs handles seconds, HTTP dates, clamping, and invalid headers", () => {
  assert.equal(parseRetryAfterMs("2"), 2000);
  assert.equal(parseRetryAfterMs("0.5"), 500);
  assert.equal(parseRetryAfterMs("999"), 60_000);
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  assert.equal(parseRetryAfterMs("Thu, 01 Jan 2026 00:00:05 GMT", now), 5000);
  assert.equal(parseRetryAfterMs("Thu, 01 Jan 2025 00:00:00 GMT", now), 0);
  assert.equal(parseRetryAfterMs("not-a-date", now), undefined);
  assert.equal(parseRetryAfterMs(undefined), undefined);
});

test("computeRetryDelayMs applies exponential backoff, 429 amplification, jitter, and zero fast-path", () => {
  assert.equal(computeRetryDelayMs(0, 1), 0);
  assert.equal(computeRetryDelayMs(0, 3, { httpStatus: 429 }), 0);

  // Midpoint random=0.5 => factor=1.0
  assert.equal(computeRetryDelayMs(1000, 1, { random: () => 0.5 }), 1000);
  assert.equal(computeRetryDelayMs(1000, 2, { random: () => 0.5 }), 2000);
  assert.equal(computeRetryDelayMs(1000, 3, { random: () => 0.5 }), 4000);
  assert.equal(computeRetryDelayMs(1000, 1, { httpStatus: 429, random: () => 0.5 }), 2000);

  // Jitter bounds [0.75x, 1.25x]
  assert.equal(computeRetryDelayMs(1000, 1, { random: () => 0 }), 750);
  assert.equal(computeRetryDelayMs(1000, 1, { random: () => 1 }), 1250);

  // Clamp at maxDelayMs
  assert.equal(computeRetryDelayMs(30_000, 4, { random: () => 1 }), 60_000);
});

test("runWithRetry reports actual backed-off delay to onRetry", async () => {
  const delays: number[] = [];
  let attempts = 0;

  const value = await runWithRetry({
    maxAttempts: 3,
    delayMs: 20,
    random: () => 0.5,
    run: async () => {
      attempts++;
      if (attempts === 1) throw new PublicError("model_request_failed", { httpStatus: 503 });
      if (attempts === 2) throw new PublicError("model_request_failed", { httpStatus: 429 });
      return "ok";
    },
    onRetry: (_attempt, _max, _error, nextDelayMs) => {
      delays.push(nextDelayMs);
    },
  });

  assert.equal(value, "ok");
  assert.deepEqual(delays, [20, 80]);
});

test("DEFAULT_REQUEST_MIN_INTERVAL_MS defaults to 10ms and interleaveByKey spreads WarmupGate keys with LPT group priority", () => {
  assert.equal(DEFAULT_REQUEST_MIN_INTERVAL_MS, 10);

  const items = [
    { id: "m1-q1", mat: 1, len: 100 },
    { id: "m1-q2", mat: 1, len: 100 },
    { id: "m2-q1", mat: 2, len: 500 },
    { id: "m2-q2", mat: 2, len: 500 },
    { id: "m2-q3", mat: 2, len: 500 },
    { id: "m3-q1", mat: 3, len: 300 },
  ];

  // Pure round-robin preserves first-seen group order
  assert.deepEqual(
    interleaveByKey(items, (x) => x.mat).map((x) => x.id),
    ["m1-q1", "m2-q1", "m3-q1", "m1-q2", "m2-q2", "m2-q3"],
  );

  // LPT-weighted round-robin launches heaviest materials first while keeping per-group relative order
  assert.deepEqual(
    interleaveByKey(items, (x) => x.mat, { weightOf: (x) => x.len }).map((x) => x.id),
    ["m2-q1", "m3-q1", "m1-q1", "m2-q2", "m1-q2", "m2-q3"],
  );
});
