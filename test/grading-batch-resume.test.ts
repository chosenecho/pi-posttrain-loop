import assert from "node:assert/strict";
import test from "node:test";
import { bindCandidate } from "../src/eval/candidate-client.js";
import { gradeEvalRun } from "../src/eval/eval-grader.js";
import { runSuiteEvaluation } from "../src/eval/eval-runner.js";
import { EvalStore, type ProbeRubric } from "../src/eval/store/index.js";

const rubric: ProbeRubric = {
  expectedBehavior: "answer", stance: "state the evidence", keyPoints: ["evidence"],
  forbidden: [], mustNotHallucinate: [], failureSignals: [],
};
function judgement(score: number): string {
  return JSON.stringify({
    verdict: "pass", score, behaviorOk: true, hallucinated: false,
    stance: 2, matchedKeyPoints: [0], forbiddenHits: [], hallucinationHits: [],
    failureSignalHits: [], style: 2, rationale: "fixture judgement"
  });
}
async function fixture(store: EvalStore): Promise<number> {
  store.freezeSuite({
    name: "batch-fixture", sha256: "b".repeat(64), manifest: {}, items: [1, 2].map((i) => ({
      itemKey: `q${i}`, videoKey: `v${i}`, probeType: "answer" as const, difficulty: "medium" as const,
      messages: [{ role: "user" as const, content: `question ${i}` }, { role: "assistant" as const, content: "evidence" }],
      rubrics: [{ turnNo: 1, expectedBehavior: "answer" as const, tactic: null, rubric }],
    }))
  });
  return (await runSuiteEvaluation({
    evalStore: store, suiteName: "batch-fixture", candidate: "candidate",
    modelId: "candidate-model", baseUrl: "http://fixture.invalid/v1",
    candidateFactory: (spec) => bindCandidate(spec, async () => "answer"), concurrency: 1, callMaxAttempts: 1,
  })).evalRunId;
}

test("failed regrade preserves the published grades and resumes only the unfinished new batch", async () => {
  const store = new EvalStore(":memory:");
  try {
    const evalRunId = await fixture(store);
    await gradeEvalRun({
      evalStore: store, evalRunId, graderModelId: "judge-a", graderPrompt: "judge a",
      runGrader: async () => judgement(90), concurrency: 1, callMaxAttempts: 1
    });
    let calls = 0;
    const partial = await gradeEvalRun({
      evalStore: store, evalRunId, graderModelId: "judge-b", graderPrompt: "judge b", regrade: true,
      runGrader: async () => { if (++calls === 2) throw new Error("fixture outage"); return judgement(10); },
      concurrency: 1, callMaxAttempts: 1
    });
    assert.equal(partial.errors, 1);
    assert.deepEqual(store.listEvalScores(evalRunId).map((s) => [s.graderModel, s.score]), [["judge-a", 90], ["judge-a", 90]]);
    assert.equal(partial.meanTurnScore, 90);
    let resumedCalls = 0;
    const resumed = await gradeEvalRun({
      evalStore: store, evalRunId, graderModelId: "judge-b", graderPrompt: "judge b",
      runGrader: async () => { resumedCalls++; return judgement(30); }, concurrency: 1, callMaxAttempts: 1
    });
    assert.equal(resumedCalls, 1);
    assert.equal(resumed.gradedTurns, 1);
    assert.equal(resumed.meanTurnScore, 20);
    assert.deepEqual(store.listEvalScores(evalRunId).map((s) => [s.graderModel, s.score]), [["judge-b", 10], ["judge-b", 30]]);
  } finally { store.close(); }
});

test("invalid grading output can retry and a failed batch never exposes a first partial score", async () => {
  const store = new EvalStore(":memory:");
  try {
    const evalRunId = await fixture(store);
    let first = true;
    const partial = await gradeEvalRun({
      evalStore: store, evalRunId, graderModelId: "judge", graderPrompt: "judge",
      runGrader: async () => { if (first) { first = false; return judgement(70); } return "invalid"; },
      concurrency: 1, callMaxAttempts: 1
    });
    assert.equal(partial.meanTurnScore, null);
    assert.equal(partial.remaining, 1);
    assert.deepEqual(store.listEvalScores(evalRunId), []);
    let attempts = 0;
    const complete = await gradeEvalRun({
      evalStore: store, evalRunId, graderModelId: "judge", graderPrompt: "judge",
      runGrader: async () => ++attempts === 1 ? "still invalid" : judgement(90),
      concurrency: 1, callMaxAttempts: 2, callRetryDelayMs: 0
    });
    assert.equal(attempts, 2);
    assert.equal(complete.meanTurnScore, 80);
    assert.equal(complete.remaining, 0);
    assert.equal(complete.skippedAlreadyGraded, 1);
  } finally { store.close(); }
});

test("recovery replaces an unparsed invalid receipt without consuming a model retry", async () => {
  const store = new EvalStore(":memory:");
  try {
    const evalRunId = await fixture(store);
    const partial = await gradeEvalRun({ evalStore: store, evalRunId, graderModelId: "judge", graderPrompt: "judge",
      runGrader: async () => { throw new Error("fixture outage"); }, concurrency: 1, callMaxAttempts: 1 });
    store.saveBatchResult({ batchId: partial.batchId!, targetId: store.listEvalPredictions(evalRunId)[0].id,
      stage: "score", data: {}, raw: "unparsed invalid receipt" });
    let calls = 0;
    const complete = await gradeEvalRun({ evalStore: store, evalRunId, graderModelId: "judge", graderPrompt: "judge",
      runGrader: async () => { calls++; return judgement(80); }, concurrency: 1, callMaxAttempts: 1 });
    assert.equal(complete.remaining, 0);
    assert.equal(complete.errors, 0);
    assert.equal(calls, 2);
    assert.equal(complete.meanTurnScore, 80);
  } finally { store.close(); }
});

test("pending grading identity conflicts before model dispatch and abandonment creates an independent batch", async () => {
  const store = new EvalStore(":memory:");
  try {
    const evalRunId = await fixture(store);
    const partial = await gradeEvalRun({
      evalStore: store, evalRunId, graderModelId: "judge-a", graderPrompt: "judge a",
      runGrader: async () => { throw new Error("fixture outage"); }, concurrency: 1, callMaxAttempts: 1
    });
    let unexpectedCalls = 0;
    await assert.rejects(gradeEvalRun({
      evalStore: store, evalRunId, graderModelId: "judge-b", graderPrompt: "judge b",
      runGrader: async () => { unexpectedCalls++; return judgement(90); }, concurrency: 1, callMaxAttempts: 1
    }), /batch_spec_conflict/);
    assert.equal(unexpectedCalls, 0);
    const complete = await gradeEvalRun({
      evalStore: store, evalRunId, graderModelId: "judge-b", graderPrompt: "judge b",
      abandonGradeBatchId: partial.batchId!, regrade: true, runGrader: async () => judgement(80), concurrency: 1, callMaxAttempts: 1
    });
    assert.notEqual(complete.batchId, partial.batchId);
    assert.equal(store.getBatch(partial.batchId!)!.status, "abandoned");
    assert.equal(complete.meanTurnScore, 80);
  } finally { store.close(); }
});
