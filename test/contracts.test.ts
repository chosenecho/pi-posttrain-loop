import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { buildCotExportDataset } from "../src/cot/export.js";
import type { CandidateTurn } from "../src/cot/store.js";
import { createCallBudget } from "../src/shared/call-budget.js";
import { runConcurrentPool } from "../src/shared/concurrency.js";
import {
  batchSpecHash,
  readEvalEngineConfig,
  restoreBatchEngineConfig,
  snapshotBatchRunnerBehavior,
} from "../src/eval/batch-spec.js";

const settings = {
  seed: Number(process.env.PROPERTY_SEED ?? 5806478),
  numRuns: process.env.EXTENDED_PROPERTIES ? 250 : 25,
};

test("5806478: complete dialogues use the final tier and omit native tool thoughts", () => {
  fc.assert(
    fc.property(fc.integer({ min: 2, max: 8 }), fc.nat(), fc.uuid(), (count, index, marker) => {
      const turns: CandidateTurn[] = Array.from({ length: count }, (_, i) => {
        const length = i === count - 1 ? 851 : 430;
        return {
          resultId: 1,
          sourceRunId: 1,
          sourceProfile: "medium",
          questionId: 1,
          materialId: 1,
          videoId: "v",
          videoKey: "v",
          turnCount: count,
          turnNo: i + 1,
          attemptId: i + 1,
          question: "q" + i,
          answer: "答".repeat(length),
          answerCharCount: length,
          lengthTier: i === count - 1 ? "long" : "short",
          history: [],
          toolSteps: [
            {
              stepNo: 1,
              toolName: "web_search",
              arguments: { query: "query" + i },
              toolOutput: "receipt" + i,
              preCallThought: marker,
            },
          ],
        };
      });
      const traces = new Map(
        turns.map((t) => [
          t.attemptId,
          {
            cotRunId: 1,
            traceId: t.attemptId,
            reasoning: "trace",
            lengthTier: t.lengthTier,
          },
        ]),
      );
      const project = (expandTurns = false) =>
        buildCotExportDataset(
          {
            getCotRun: () => {
              throw Error("unexpected query");
            },
            getPassedCotMap: () => traces,
            queryCandidateTurns: ({ tiers } = {}) =>
              turns.filter((t) => !tiers || tiers.includes(t.lengthTier)).reverse(),
          },
          { expandTurns, tiers: ["long"], generalizeTools: false },
        );
      for (const expanded of [false, true]) {
        const output = project(expanded);
        assert.equal(output.train.length, 1);
        assert.equal(output.omittedNativeToolThoughts, expanded ? 1 : count);
        const sample = JSON.stringify(output.train[0]!.sample);
        assert.ok(!sample.includes(marker));
        for (let i = expanded ? count - 1 : 0; i < count; i++) {
          assert.ok(sample.includes("receipt" + i) && sample.includes("query" + i));
        }
      }
      const missing = turns[index % count]!;
      traces.get(missing.attemptId)!.reasoning = " ";
      assert.equal(project().train.length, 0);
      traces.get(missing.attemptId)!.reasoning = "trace";
      turns.splice(index % count, 1);
      assert.equal(project().train.length, 0);
    }),
    settings,
  );
});

test("9899505: shared tool budget charges every reservation including duplicate ids and failures", () => {
  fc.assert(
    fc.property(fc.nat(10), fc.array(fc.boolean(), { minLength: 12 }), (limit, outcomes) => {
      const budget = createCallBudget(limit);
      for (const [i, ok] of outcomes.entries()) {
        const permit = budget.claim(ok ? "tool" : "failed");
        assert.deepEqual(permit, i < limit ? { sequence: i + 1 } : undefined);
      }
    }),
    settings,
  );
});

test("9899505: cancellation drains workers and retains the first failure", async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 2, max: 8 }), fc.nat(), async (width, n) => {
      const primary = new Error("initial failure");
      const items = Array.from({ length: width * 2 }, (_, i) => i);
      let started = 0;
      let settled = 0;
      await assert.rejects(
        runConcurrentPool(items, width, async (i, _, signal) => {
          started++;
          if (i === n % width) throw primary;
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          await new Promise<void>((resolve) => setImmediate(resolve));
          settled++;
          throw Error("cleanup");
        }),
        (error) => error === primary,
      );
      assert.equal(started, width);
      assert.equal(settled, width - 1);
    }),
    settings,
  );
});

test("6789127: evaluation settings survive resume and preserve ordered behavior without credentials", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("off", "low", "medium", "high"),
      fc.integer({ min: 1, max: 60000 }),
      fc.uuid(),
      (level, timeout, key) => {
        const env = {
          LLM_BASE_URL: "http://127.0.0.1:1/v1",
          LLM_API_KEY: key,
          LLM_MODEL: "default",
          EVAL_LLM_MODEL: "judge",
          LLM_TIMEOUT_MS: "90000",
          EVAL_LLM_TIMEOUT_MS: String(timeout),
          LLM_THINKING_LEVEL: "max",
          EVAL_LLM_THINKING_LEVEL: level,
        };
        const config = readEvalEngineConfig(env);
        const spec = snapshotBatchRunnerBehavior(config);
        assert.equal(spec.thinkingLevel, level);
        assert.equal(spec.modelId, "judge");
        assert.equal(config.timeoutMs, timeout);
        assert.ok(!JSON.stringify(spec).includes(key));
        const restored = restoreBatchEngineConfig(spec, "grader", { ...env, EVAL_LLM_THINKING_LEVEL: "max" });
        assert.equal(restored.timeoutMs, timeout);
        assert.deepEqual(snapshotBatchRunnerBehavior(restored), spec);
        const hash = batchSpecHash({ spec, targets: [1, 2] });
        assert.equal(hash, batchSpecHash({ targets: [1, 2], spec }));
        assert.notEqual(hash, batchSpecHash({ spec, targets: [2, 1] }));
      },
    ),
    settings,
  );
});
