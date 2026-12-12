import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { batchSpecHash } from "../src/eval/batch-spec.js";
import { EvalStore } from "../src/eval/store/index.js";
import { runSuiteEvaluation, type RunSuiteEvaluationOptions } from "../src/eval/eval-runner.js";
import { gradeEvalRun } from "../src/eval/eval-grader.js";
import { buildEvalReport } from "../src/eval/report.js";
import { bindCandidate } from "../src/eval/candidate-client.js";
import { storeConnection } from "./fixtures/store-connection.js";

test("9899505: build slots and consumed attempts survive replay and failed checkpoint writes", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 6 }), fc.nat(12), (count, offset) => {
      const store = new EvalStore(":memory:");
      try {
        const create = () => store.createRun({ kind: "probe_build", config: {}, prompts: {}, skills: [] });
        const executionRunId = create();
        const { record } = store.insertSourceMaterial({ videoId: "v", content: "known source" });
        const spec = {
          version: 1 as const,
          modelId: "fixture",
          allowedTypes: ["correct_premise" as const],
          maxProbesPerVideo: count,
          maxRevisions: 2,
          maxAnswerAttempts: 3,
          skills: [],
          prompts: { probeWriter: "a", probeCritic: "b", reference: "c", verifier: "d", adversary: "e" },
        };
        const input = {
          sourceMaterialId: record.id,
          sourceSha256: record.contentSha256,
          executionRunId,
          spec,
          specHash: batchSpecHash(spec),
        };
        const planId = store.createBuildPlan(input);
        const callId = store.startBuildPlanning(planId, {
          runRef: "build",
          role: "probe_writer",
          model: "fixture",
          inputRefs: {},
        });
        const drafts = Array.from({ length: count }, (_, i) => ({
          probeType: "correct_premise" as const,
          persona: "user",
          targetTurns: 1,
          question: "question" + i,
          anchor: "known",
          trap: "none",
        }));
        const commit = () =>
          store.commitBuildBatch({
            planId,
            executionRunId,
            callId,
            raw: "fixture",
            drafts,
            anchorVerified: drafts.map(() => true),
          });
        commit();
        const slots = store.listBuildSlots(planId);
        assert.equal(slots.length, count);
        const index = offset % count;
        const slot = slots[index]!;
        const checkpoint = { ...slot.checkpoint, attempt: 2 };
        const change = { slotId: slot.id, executionRunId, checkpoint };
        assert.throws(
          () =>
            store.commitBuildCheckpoint(change, () => {
              throw Error("fault");
            }),
          /fault/,
        );
        assert.deepEqual(store.listBuildSlots(planId), slots);
        store.commitBuildCheckpoint(change);
        commit();
        const resume = create();
        store.linkBuildExecution(resume, planId);
        store.materializeBuildSlots(planId, resume);
        const replayed = store.listBuildSlots(planId);
        assert.deepEqual(
          replayed.map((s) => [s.id, s.probeId]),
          slots.map((s) => [s.id, s.probeId]),
        );
        assert.deepEqual(replayed[index]!.checkpoint, checkpoint);
        assert.notEqual(store.createBuildPlan({ ...input, executionRunId: resume }), planId);
      } finally {
        store.close();
      }
    }),
    { seed: Number(process.env.PROPERTY_SEED ?? 9899505), numRuns: process.env.EXTENDED_PROPERTIES ? 50 : 8 },
  );
});

test("6789127: calibration publishes only complete revisions across repeated interruptions", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 3 }), fc.nat(5), (count, cut) => {
      const store = new EvalStore(":memory:");
      try {
        const runId = store.createRun({ kind: "probe_build", config: {}, prompts: {}, skills: [] });
        const { record } = store.insertSourceMaterial({ videoId: "fixture", content: "material" });
        const objectId = store.createProbe({
          runId,
          sourceMaterialId: record.id,
          slotIndex: 1,
          probeType: "correct_premise",
          persona: "test",
          targetTurns: count,
          question: "question",
          anchor: "material",
          trap: "trap",
          anchorVerified: true,
        });
        const targetIds = Array.from({ length: count }, (_, i) => i + 1);
        for (const turnNo of targetIds) {
          store.saveProbeTurn({
            probeId: objectId,
            turnNo,
            expectedBehavior: "answer",
            userContent: "user" + turnNo,
            referenceAnswer: "answer" + turnNo,
            rubric: {
              expectedBehavior: "answer",
              stance: "stance",
              keyPoints: ["k"],
              forbidden: ["f"],
              mustNotHallucinate: ["h"],
              failureSignals: ["s"],
            },
          });
        }
        const kind = "calibration";
        const inputHash = store.getBatchInputHash(kind, objectId, targetIds);
        const publish = (id: number) => store.publishBatch(id, { difficulty: "medium" });
        let previous: number | undefined;
        for (const revision of [1, 2]) {
          const spec = { revision };
          const specHash = batchSpecHash(spec);
          const { id } = store.beginBatch({ kind, objectId, inputHash, spec, specHash, targetIds });
          const stages = targetIds.flatMap((targetId) => [
            { batchId: id, targetId, stage: "bare" as const, data: { bareAnswer: "fixture" } },
            { batchId: id, targetId, stage: "score" as const, data: { score: revision * 30, behaviorOk: true } },
          ]);
          for (const [i, stage] of stages.entries()) {
            if (i === cut % stages.length) {
              for (let retry = 0; retry < 2; retry++) {
                store.failBatch(id, "interrupted", "fixture");
                assert.throws(() => store.resumeBatch(id, { specHash: "wrong" }), /batch_spec_conflict/);
                store.resumeBatch(id, { specHash, inputHash });
                assert.equal(store.listBatchResults(id).length, i);
              }
            }
            assert.throws(() => publish(id), /batch_incomplete/);
            assert.equal(store.getBatchState(kind, objectId).published?.id, previous);
            store.saveBatchResult(stage);
          }
          publish(id);
          assert.equal(store.getBatchState(kind, objectId).published?.id, id);
          assert.throws(() => store.saveBatchResult(stages[0]!), /batch_immutable/);
          previous = id;
        }
      } finally {
        store.close();
      }
    }),
    { seed: Number(process.env.PROPERTY_SEED ?? 41), numRuns: process.env.EXTENDED_PROPERTIES ? 40 : 6 },
  );
});

test("6789127: resume skips committed turns and scores under an immutable evaluation spec", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 2, max: 6 }),
      fc.nat(40),
      fc.constantFrom("gold", "self"),
      async (count, offset, historyMode) => {
        const evalStore = new EvalStore(":memory:");
        try {
          const cut = offset % count;
          const rubric = {
            expectedBehavior: "answer" as const,
            stance: "s",
            keyPoints: ["key"],
            forbidden: ["bad"],
            mustNotHallucinate: ["hallucination"],
            failureSignals: ["wrong"],
          };
          evalStore.freezeSuite({
            name: "suite",
            sha256: "a".repeat(64),
            manifest: { itemCount: count },
            items: Array.from({ length: count }, (_, i) => ({
              itemKey: "item:" + i,
              videoKey: "v" + i,
              probeType: "correct_premise" as const,
              difficulty: "medium" as const,
              messages: [
                { role: "user" as const, content: "question" + i },
                { role: "assistant" as const, content: "gold" + i },
              ],
              rubrics: [{ turnNo: 1, expectedBehavior: "answer" as const, tactic: null, rubric }],
            })),
          });
          const db = storeConnection(evalStore);
          assert.throws(() => db.exec("UPDATE suite_versions SET name='replaced'"), /immutable/);
          assert.throws(() => db.exec("DELETE FROM suite_items"), /frozen|immutable|delete/i);
          let failing = true;
          const successes = new Set<string>();
          const options: RunSuiteEvaluationOptions = {
            evalStore,
            suiteName: "suite",
            candidate: "fixture",
            modelId: "candidate",
            baseUrl: "http://127.0.0.1:1/v1",
            environment: {},
            concurrency: 1,
            historyMode,
            callMaxAttempts: 1,
            candidateFactory: (spec) =>
              bindCandidate(spec, async ({ messages }) => {
                const question = messages.at(-1)!.content;
                if (failing && successes.size >= cut) throw new Error("synthetic outage");
                assert.ok(!successes.has(question));
                successes.add(question);
                return "answer " + question;
              }),
          };
          const first = await runSuiteEvaluation(options);
          assert.equal(first.completedTurns, cut);
          failing = false;
          const resume = { ...options, resumeRunId: first.evalRunId };
          await assert.rejects(runSuiteEvaluation({ ...resume, modelId: "different" }));
          const second = await runSuiteEvaluation(resume);
          assert.equal(second.skippedExistingTurns, cut);
          assert.equal(second.completedTurns, count);
          assert.equal((await runSuiteEvaluation(resume)).skippedExistingTurns, count);
          assert.equal(successes.size, count);
          let gradeCalls = 0;
          const grade = (evalRunId = first.evalRunId) =>
            gradeEvalRun({
              evalStore,
              evalRunId,
              graderPrompt: "grade",
              graderModelId: "judge",
              concurrency: 1,
              callMaxAttempts: 1,
              graderClient: {
                execute: async () => {
                  gradeCalls++;
                  return {
                    text: JSON.stringify({
                      verdict: "pass",
                      score: gradeCalls === 1 ? 85 : 95,
                      behaviorOk: true,
                      hallucinated: false,
                      stance: 2,
                      matchedKeyPoints: [0],
                      forbiddenHits: [],
                      hallucinationHits: [],
                      failureSignalHits: [],
                      style: 2,
                      rationale: "ok",
                    }),
                    toolAttempts: [],
                    toolSteps: [],
                    durationMs: 0,
                  };
                },
              },
            });
          assert.equal((await grade()).gradedTurns, count);
          const replayed = await grade();
          assert.equal(replayed.skippedAlreadyGraded, count);
          assert.equal(replayed.errors, 0);
          assert.equal(replayed.gradedTurns, 0);
          assert.equal(gradeCalls, count);
          const other = await runSuiteEvaluation({
            ...options,
            candidate: "target",
            limit: 1,
            candidateFactory: (spec) => bindCandidate(spec, async () => "target answer"),
          });
          const compare = () =>
            buildEvalReport({
              evalStore,
              baselineCandidate: "fixture",
              historyMode,
              runIds: [first.evalRunId, other.evalRunId],
            }).comparisons[0]!;
          assert.equal(compare().deltaMeanItemScore, null);
          await grade(other.evalRunId);
          const pair = compare();
          assert.equal(pair.sharedItems, 1);
          assert.equal(pair.deltaMeanItemScore, 10);
        } finally {
          evalStore.close();
        }
      },
    ),
    { numRuns: process.env.EXTENDED_PROPERTIES ? 50 : 5, seed: Number(process.env.PROPERTY_SEED ?? 6789127) },
  );
});
