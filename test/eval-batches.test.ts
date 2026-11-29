import { test } from "node:test";
import assert from "node:assert/strict";
import { EvalStore } from "../src/eval/store/index.js";
import { batchSpecHash } from "../src/eval/batch-spec.js";
import { runSuiteEvaluation } from "../src/eval/eval-runner.js";
import { bindCandidate } from "../src/eval/candidate-client.js";

const rubric = {
  expectedBehavior: "answer" as const, stance: "s", keyPoints: [], forbidden: [],
  mustNotHallucinate: [], failureSignals: [],
};

test("batch results publish atomically and completed batches stay immutable", () => {
  const store = new EvalStore(":memory:");
  try {
    const source = store.insertSourceMaterial({ videoId: "v", content: "body" }).record;
    const run = store.createRun({ kind: "probe_build", config: {}, prompts: {}, skills: [] });
    const probe = store.createProbe({
      runId: run, sourceMaterialId: source.id, slotIndex: 1, probeType: "answer", persona: "p",
      targetTurns: 1, question: "q", anchor: "body", trap: "", anchorVerified: true,
    });
    store.saveProbeTurn({
      probeId: probe, turnNo: 1, expectedBehavior: "answer", userContent: "q", referenceAnswer: "a", rubric,
    });
    store.saveCalibration({
      probeId: probe, turnNo: 1, bareModel: "legacy-b", graderModel: "legacy-g", bareAnswer: "old",
      behaviorOk: true, score: 80, detail: {},
    });
    assert.equal(store.listCalibrationsForProbe(probe, { bareModel: "legacy-b", graderModel: "legacy-g" })[0]?.score, 80);
    assert.deepEqual(store.listCalibrationsForProbe(probe, { graderModel: "other" }), []);
    const inputHash = store.getBatchInputHash("calibration", probe, [1]);
    const batch = store.beginBatch({
      kind: "calibration", objectId: probe, spec: { version: 1 },
      specHash: batchSpecHash({ version: 1 }), inputHash, targetIds: [1],
    });
    assert.throws(() => store.publishBatch(batch.id, { difficulty: "easy" }), /batch_incomplete/);
    store.saveBatchResult({ batchId: batch.id, targetId: 1, stage: "bare", data: { bareAnswer: "a" } });
    store.saveBatchResult({
      batchId: batch.id, targetId: 1, stage: "score",
      data: { bareModel: "b", graderModel: "g", bareAnswer: "a", behaviorOk: true, score: 90, detail: {} },
    });
    store.publishBatch(batch.id, { difficulty: "easy" });
    assert.equal(store.getBatchState("calibration", probe).published?.id, batch.id);
    assert.equal(store.listCompleteCalibrationsForProbe(probe, 1)[0]?.score, 90);
    assert.throws(() => store.saveBatchResult({
      batchId: batch.id, targetId: 1, stage: "score", data: { score: 10 },
    }), /batch_immutable/);
    const next = store.beginBatch({
      kind: "calibration", objectId: probe, spec: { version: 2 },
      specHash: batchSpecHash({ version: 2 }), inputHash, targetIds: [1],
    });
    assert.equal(store.listCompleteCalibrationsForProbe(probe, 1).length, 0);
    assert.deepEqual(store.listCalibrationsForProbe(probe).map(row => [row.bareModel, row.graderModel, row.score]), [["b", "g", 90]]);
    assert.equal(store.listCalibrationsForProbe(probe, { bareModel: "b", graderModel: "g" }).length, 1);
    assert.deepEqual(store.listCalibrationsForProbe(probe, { bareModel: "other" }), []);
    assert.deepEqual(store.listCalibrationsForProbe(probe, { graderModel: "other" }), []);
    store.abandonBatch(next.id);
    assert.equal(store.listCompleteCalibrationsForProbe(probe, 1)[0]?.score, 90);
  } finally { store.close(); }
});

async function gradingFixture(store: EvalStore): Promise<number> {
  store.freezeSuite({
    name: "s", sha256: "a".repeat(64), manifest: {},
    items: [1, 2].map(i => ({
      itemKey: `q${i}`, videoKey: `v${i}`, probeType: "answer" as const,
      messages: [{ role: "user" as const, content: `q${i}` }, { role: "assistant" as const, content: "a" }],
      rubrics: [{ turnNo: 1, expectedBehavior: "answer" as const, tactic: null, rubric }],
    })),
  });
  return (await runSuiteEvaluation({
    evalStore: store, suiteName: "s", candidate: "c", modelId: "m", baseUrl: "http://fixture.invalid/v1",
    candidateFactory: spec => bindCandidate(spec, async () => "answer"), concurrency: 1, callMaxAttempts: 1,
  })).evalRunId;
}

function beginGrading(store: EvalStore, run: number) {
  const targetIds = store.listEvalPredictions(run).map(p => p.id);
  const spec = { version: 1 };
  return store.beginBatch({
    kind: "grading", objectId: run, targetIds, spec, specHash: batchSpecHash(spec),
    inputHash: store.getBatchInputHash("grading", run, targetIds),
  });
}

function recordGrade(store: EvalStore, batchId: number, predictionId: number, callId?: number) {
  store.saveBatchResult({
    batchId, targetId: predictionId, stage: "score", callId,
    data: {
      predictionId, graderModel: "g", behaviorOk: true, stance: 2, keyPointCoverage: 1,
      forbiddenHits: 0, hallucinationHits: 0, failureSignalHits: 0, style: 2, score: 90, detail: {},
    },
  });
}

test("grading rejects forged target subsets and unverified spec hashes", async () => {
  const store = new EvalStore(":memory:");
  try {
    const run = await gradingFixture(store);
    const ids = store.listEvalPredictions(run).map(p => p.id);
    const spec = { version: 1 };
    assert.throws(() => store.beginBatch({
      kind: "grading", objectId: run, targetIds: ids, spec, specHash: "forged",
      inputHash: store.getBatchInputHash("grading", run, ids),
    }), /batch_spec_hash_invalid/);
    assert.throws(() => store.getBatchInputHash("grading", run, [ids[0]!]), /batch_target_invalid/);
  } finally { store.close(); }
});

test("changed prediction content invalidates publication and blocks resume", async () => {
  const store = new EvalStore(":memory:");
  try {
    const run = await gradingFixture(store);
    const batch = beginGrading(store, run);
    for (const predictionId of batch.targetIds) recordGrade(store, batch.id, predictionId);
    store.publishBatch(batch.id);
    assert.equal(store.listEvalScores(run).length, 2);
    const prediction = store.listEvalPredictions(run)[0]!;
    store.saveEvalPrediction({ ...prediction, outputText: "changed answer" });
    assert.equal(store.getBatchState("grading", run).invalidated, true);
    assert.equal(store.getBatchState("grading", run).published, null);
    assert.deepEqual(store.listEvalScores(run), []);
    assert.throws(() => store.resumeBatch(batch.id), /batch_input_conflict/);
    assert.equal(store.listBatchResults(batch.id).length, 2);
  } finally { store.close(); }
});

test("a result transaction rolls back its call receipt with the result and rejects cross-target data", async () => {
  const store = new EvalStore(":memory:");
  try {
    const run = await gradingFixture(store);
    const batch = beginGrading(store, run);
    const predictionId = batch.targetIds[0]!;
    const callId = store.startCall({
      runRef: `eval_grade:${run}`, role: "eval_grader", model: "g", inputRefs: { prediction_id: predictionId },
    });
    assert.throws(() => store.transaction(() => {
      recordGrade(store, batch.id, predictionId, callId);
      throw new Error("fixture rollback");
    }), /fixture rollback/);
    assert.equal(store.getAgentCall(callId)?.output, null);
    assert.deepEqual(store.listBatchResults(batch.id), []);
    assert.throws(() => store.saveBatchResult({
      batchId: batch.id, targetId: predictionId, stage: "score", callId,
      data: { predictionId: batch.targetIds[1], score: 90, behaviorOk: true },
    }), /batch_target_invalid/);
    assert.equal(store.getAgentCall(callId)?.output, null);
    const otherCallId = store.startCall({
      runRef: `eval_grade:${run}`, role: "eval_grader", model: "g",
      inputRefs: { prediction_id: batch.targetIds[1] },
    });
    assert.throws(() => recordGrade(store, batch.id, predictionId, otherCallId), /batch_call_invalid/);
  } finally { store.close(); }
});
