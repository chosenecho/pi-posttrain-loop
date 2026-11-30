import assert from "node:assert/strict";
import test from "node:test";
import { runProbeCalibration, type RunProbeCalibrationOptions } from "../src/eval/calibrate.js";
import { freezeEvalSuite } from "../src/eval/suite-freeze.js";
import { EvalStore, type ProbeRubric } from "../src/eval/store/index.js";

const rubric: ProbeRubric = { expectedBehavior: "answer", stance: "结构", keyPoints: ["结构"], forbidden: [], mustNotHallucinate: [], failureSignals: [] };
function seed(store: EvalStore) {
  const source = store.insertSourceMaterial({ videoId: "BV_BATCH", content: "结构决定位置", splitSnapshot: "test" }).record;
  const runId = store.createRun({ kind: "probe_build", config: {}, prompts: {}, skills: [] });
  const id = store.createProbe({ runId, sourceMaterialId: source.id, slotIndex: 1, probeType: "answer", persona: "学生", targetTurns: 2, question: "结构？", anchor: "结构", trap: "泛化", anchorVerified: true });
  for (const turnNo of [1, 2]) store.saveProbeTurn({ probeId: id, turnNo, expectedBehavior: "answer", userContent: `结构${turnNo}？`, referenceAnswer: "结构决定位置", rubric, attempts: 1 });
  store.setProbeStatus(id, "accepted"); store.finishRun(runId, "completed");
  return store.getProbe(id)!;
}
function grade(score: number) {
  return JSON.stringify({ behaviorOk: true, score, hallucinated: false, rationale: "ok" });
}

test("calibration retains a published batch and resumes only the missing grading checkpoint", async () => {
  const store = new EvalStore(":memory:");
  try {
    const probe = seed(store);
    const base = { evalStore: store, probes: [probe], prompts: { bareAnswer: "bare", evalGrader: "grade" }, skills: [], bareModelId: "bare", graderModelId: "judge", callMaxAttempts: 1, callRetryDelayMs: 0 };
    let bareCalls = 0, gradeCalls = 0;
    const first = await runProbeCalibration({ ...base, runBareModel: async () => { bareCalls++; return "answer"; }, runGrader: async () => { gradeCalls++; return grade(90); } });
    assert.equal(first.errors, 0);
    assert.equal(store.getProbe(probe.id)?.difficulty, "easy");
    const published = store.getBatchState("calibration", probe.id).published!;
    gradeCalls = 0;
    const second = await runProbeCalibration({ ...base, recalibrate: true, runBareModel: async () => { bareCalls++; return "new answer"; }, runGrader: async () => { if (++gradeCalls === 2) throw new Error("offline"); return grade(10); } });
    assert.equal(second.errors, 1);
    assert.equal(store.getProbe(probe.id)?.difficulty, "easy");
    assert.equal(store.getBatchState("calibration", probe.id).published?.id, published.id);
    const pending = store.getBatchState("calibration", probe.id).pending!;
    assert.ok(pending);
    await assert.rejects(freezeEvalSuite({ evalStore: store, name: "pending", allowActiveRuns: true, allowUncalibrated: true, maxEasyRatio: 1 }), /calibration_incomplete/);
    const callsBeforeResume = bareCalls;
    const resumed = await runProbeCalibration({ ...base, runBareModel: async () => { bareCalls++; return "unexpected"; }, runGrader: async () => { gradeCalls++; return grade(10); } });
    assert.equal(resumed.calibrated, 1);
    assert.equal(bareCalls, callsBeforeResume);
    assert.equal(store.getProbe(probe.id)?.difficulty, "hard");
    assert.equal(store.getBatchState("calibration", probe.id).published?.id, pending.id);
    const zeroCalls = async () => { throw new Error("completed batch must not call models"); };
    const repeated = await runProbeCalibration({ ...base, resumeCalibrationBatchId: pending.id, runBareModel: zeroCalls, runGrader: zeroCalls });
    assert.equal(repeated.totalAgentCalls, 0);
    const frozen = await freezeEvalSuite({ evalStore: store, name: "complete", maxEasyRatio: 1 });
    assert.equal(frozen.itemCount, 1);
    assert.deepEqual(store.getSuite("complete")?.manifest.calibrationBatches, [{ probeId: probe.id, batchId: pending.id, specHash: pending.specHash }]);
  } finally { store.close(); }
});

test("implicit resume detects changed prompts before calls and explicit abandon permits replacement", async () => {
  const store = new EvalStore(":memory:");
  try {
    const probe = seed(store);
    const base = { evalStore: store, probes: [probe], prompts: { bareAnswer: "bare", evalGrader: "grade" }, skills: [], bareModelId: "bare", graderModelId: "judge", callMaxAttempts: 1, callRetryDelayMs: 0 };
    await runProbeCalibration({ ...base, runBareModel: async () => "answer", runGrader: async () => { throw new Error("offline"); } });
    const pending = store.getBatchState("calibration", probe.id).pending!;
    let calls = 0;
    const changed = { ...base, prompts: { bareAnswer: "changed", evalGrader: "grade" }, runBareModel: async () => { calls++; return "answer"; }, runGrader: async () => { calls++; return grade(90); } };
    await assert.rejects(runProbeCalibration(changed), /calibration_spec_conflict/);
    assert.equal(calls, 0);
    const replacement = await runProbeCalibration({ ...changed, abandonCalibrationBatchId: pending.id });
    assert.equal(replacement.calibrated, 1);
    assert.equal(store.getBatch(pending.id)?.status, "abandoned");
    assert.notEqual(store.getBatchState("calibration", probe.id).published?.id, pending.id);
  } finally { store.close(); }
});

test("resume parses committed raw grader receipts without another remote call", async () => {
  const store = new EvalStore(":memory:");
  try {
    const probe = seed(store);
    const base = { evalStore: store, probes: [probe], prompts: { bareAnswer: "bare", evalGrader: "grade" }, skills: [], bareModelId: "bare", graderModelId: "judge", callMaxAttempts: 1, callRetryDelayMs: 0 };
    await runProbeCalibration({ ...base, runBareModel: async () => "answer", runGrader: async () => { throw new Error("offline"); } });
    const pending = store.getBatchState("calibration", probe.id).pending!;
    store.resumeBatch(pending.id);
    store.saveBatchResult({ batchId: pending.id, targetId: 1, stage: "score", raw: grade(90), data: {} });
    let graderCalls = 0, bareCalls = 0;
    const resumed = await runProbeCalibration({ ...base, resumeCalibrationBatchId: pending.id, runBareModel: async () => { bareCalls++; return "answer"; }, runGrader: async () => { graderCalls++; return grade(90); } });
    assert.equal(resumed.errors, 0);
    assert.equal(bareCalls, 1, "only the second turn needs a bare answer");
    assert.equal(graderCalls, 1, "the first grading receipt is already committed");
    assert.equal(store.getProbe(probe.id)?.difficulty, "easy");
  } finally { store.close(); }
});

for (const invalidStage of ["bare", "score"]) {
  test(`invalid ${invalidStage} output retries within the same calibration execution`, async () => {
    const store = new EvalStore(":memory:");
    try {
      const probe = seed(store);
      let bareCalls = 0, graderCalls = 0;
      const summary = await runProbeCalibration({ evalStore: store, probes: [probe], prompts: { bareAnswer: "bare", evalGrader: "grade" }, skills: [], bareModelId: "bare", graderModelId: "judge", callMaxAttempts: 2, callRetryDelayMs: 0,
        runBareModel: async () => ++bareCalls === 1 && invalidStage === "bare" ? " " : "answer",
        runGrader: async () => ++graderCalls === 1 && invalidStage === "score" ? "invalid JSON" : grade(90),
      });
      assert.equal(summary.errors, 0);
      assert.equal(bareCalls, invalidStage === "bare" ? 3 : 2);
      assert.equal(graderCalls, invalidStage === "score" ? 3 : 2);
      assert.equal(store.getProbe(probe.id)?.difficulty, "easy");
    } finally { store.close(); }
  });
  test(`invalid ${invalidStage} receipt is replaced on the next calibration execution`, async () => {
    const store = new EvalStore(":memory:");
    try {
      const probe = seed(store);
      const base = { evalStore: store, probes: [probe], prompts: { bareAnswer: "bare", evalGrader: "grade" }, skills: [], bareModelId: "bare", graderModelId: "judge", callMaxAttempts: 1, callRetryDelayMs: 0 };
      const first = await runProbeCalibration({ ...base, runBareModel: async () => invalidStage === "bare" ? " " : "answer", runGrader: async () => "invalid JSON" });
      assert.equal(first.errors, 1);
      const batchId = store.getBatchState("calibration", probe.id).pending!.id;
      assert.equal(store.listBatchResults(batchId).find((entry) => entry.stage === invalidStage)?.data.invalid, true);
      let bareCalls = 0, graderCalls = 0;
      const resumed = await runProbeCalibration({ ...base, runBareModel: async () => { bareCalls++; return "answer"; }, runGrader: async () => { graderCalls++; return grade(90); } });
      assert.equal(resumed.errors, 0);
      assert.equal(bareCalls, invalidStage === "bare" ? 2 : 1, "valid bare checkpoints remain reusable");
      assert.equal(graderCalls, 2);
      assert.equal(store.getBatchState("calibration", probe.id).published?.id, batchId);
    } finally { store.close(); }
  });
}

for (const change of ["model", "prompt", "behavior", "skills"] as const) {
  test(`explicit calibration resume rejects changed ${change} before model calls`, async () => {
    const store = new EvalStore(":memory:");
    try {
      const probe = seed(store);
      let originalGraderCalls = 0;
      const base: RunProbeCalibrationOptions = {
        evalStore: store, probes: [probe], prompts: { bareAnswer: "bare", evalGrader: "grade" }, skills: [],
        bareModelId: "bare-A", graderModelId: "judge-A", callMaxAttempts: 1, callRetryDelayMs: 0,
        runnerBehaviors: { bare: { endpoint: "https://example.test/v1", modelId: "bare-A", maxTokens: 100, contextWindow: 1000, thinkingLevel: "off", roleThinkingLevels: {} } },
        runBareModel: async () => "answer",
        runGrader: async () => { if (++originalGraderCalls === 2) throw new Error("offline"); return grade(90); },
      };
      await runProbeCalibration(base);
      const batch = store.getBatchState("calibration", probe.id).pending!;
      const resultsBefore = store.listBatchResults(batch.id);
      const overrides: Partial<RunProbeCalibrationOptions> = change === "model"
        ? { bareModelId: "bare-B", graderModelId: "judge-B" }
        : change === "prompt" ? { prompts: { bareAnswer: "bare-B", evalGrader: "grade-B" } }
        : change === "behavior" ? { runnerBehaviors: { bare: { ...base.runnerBehaviors!.bare!, maxTokens: 200 } } }
        : { skills: [{ name: "changed", path: "fixture", status: "ready", sha256: "different" }] };
      let calls = 0;
      await assert.rejects(runProbeCalibration({ ...base, ...overrides, resumeCalibrationBatchId: batch.id,
        runBareModel: async () => { calls++; return "B answer"; },
        runGrader: async () => { calls++; return grade(10); },
      }), /calibration_spec_conflict/);
      assert.equal(calls, 0);
      assert.deepEqual(store.listBatchResults(batch.id), resultsBefore);
      assert.equal(store.getBatchState("calibration", probe.id).published, null);
      const resumed = await runProbeCalibration({ ...base, resumeCalibrationBatchId: batch.id, runGrader: async () => grade(90) });
      assert.equal(resumed.errors, 0);
      assert.equal(store.getBatchState("calibration", probe.id).published?.id, batch.id);
    } finally { store.close(); }
  });
}

test("a failing publication notification does not try to fail an immutable completed calibration", async () => {
  class ObservedStore extends EvalStore {
    failedBatches = 0;
    override failBatch(...args: Parameters<EvalStore["failBatch"]>): void {
      this.failedBatches++;
      super.failBatch(...args);
    }
  }
  const store = new ObservedStore(":memory:");
  try {
    const probe = seed(store);
    await assert.rejects(runProbeCalibration({
      evalStore: store, probes: [probe], prompts: { bareAnswer: "bare", evalGrader: "grade" }, skills: [],
      bareModelId: "bare", graderModelId: "judge", callMaxAttempts: 1,
      runBareModel: async () => "answer", runGrader: async () => grade(90),
      onProgress: line => { if (line.includes(" -> ")) throw new Error("notification unavailable"); },
    }));
    assert.equal(store.failedBatches, 0);
    const state = store.getBatchState("calibration", probe.id);
    assert.equal(state.pending, null);
    assert.equal(state.published?.status, "completed");
    assert.equal(store.listCalibrationsForProbe(probe.id).length, 2);
    assert.equal(store.getProbe(probe.id)?.difficulty, "easy");
  } finally { store.close(); }
});

test("new freeze does not treat complete legacy calibration as verified", async () => {
  const store = new EvalStore(":memory:");
  try {
    const probe = seed(store);
    for (const turnNo of [1, 2]) store.saveCalibration({ probeId: probe.id, turnNo, bareModel: "old", graderModel: "old", bareAnswer: "answer", behaviorOk: true, score: 90, detail: {} });
    store.setProbeDifficulty(probe.id, "easy");
    await assert.rejects(freezeEvalSuite({ evalStore: store, name: "legacy", allowUncalibrated: true, maxEasyRatio: 1 }), /calibration_incomplete/);
  } finally { store.close(); }
});
