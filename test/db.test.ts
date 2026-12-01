import { storeConnection } from "./fixtures/store-connection.js";
import assert from "node:assert/strict";
import test from "node:test";
import { DataMakerStore } from "../src/synth/store/index.js";

function setupStore(): DataMakerStore {
  return new DataMakerStore(":memory:");
}

function createSampleRun(store: DataMakerStore, overrides: { maxAttempts?: number; maxTurns?: number } = {}): number {
  return store.createRun({
    kind: "answer_judge",
    maxAttempts: overrides.maxAttempts ?? 3,
    maxTurns: overrides.maxTurns ?? 1,
    config: { model: { id: "test-model" }, inputSchemaVersion: "v1" },
    prompts: { answer: "回答提示词", judge: "质检提示词" },
    skills: [],
    exportPolicy: { format: "messages_jsonl", training_enabled: false },
  });
}

test("startup recovery marks orphaned running records as interrupted without touching passed results", () => {
  const store = setupStore();
  try {
    const mat = store.upsertMaterial({ videoId: "BV4/P001", content: "中断恢复原文" });
    const q1 = store.insertQuestion({ id: 1, materialId: mat.id, question: "已完成问题" }).record;
    const q2 = store.insertQuestion({ id: 2, materialId: mat.id, question: "中途崩溃问题" }).record;
    const q3 = store.insertQuestion({ id: 3, materialId: mat.id, question: "崩溃时尚未派发的问题" }).record;
    const runId = createSampleRun(store, { maxAttempts: 3, maxTurns: 1 });
    const items = store.createRunItems(runId, [q1.id, q2.id, q3.id]);

    // Item 1 completed & in results
    const i1 = items.get(q1.id)!;
    store.startRunItem(i1);
    const t1 = store.createTurn({ runItemId: i1, turnNo: 1 });
    const a1 = store.startAttempt({ turnId: t1, attemptNo: 1 });
    const ca1 = store.startModelCall({ runId, role: "answer", turnId: t1, attemptId: a1, inputRefs: {} });
    store.finishModelCall(ca1, "完整回答");
    store.recordAttemptAnswer(a1, "完整回答");
    const cj1 = store.startModelCall({ runId, role: "judge", turnId: t1, attemptId: a1, inputRefs: {} });
    store.commitJudgeOutcome({
      runItemId: i1, turnId: t1, turnNo: 1, attemptId: a1, judgeCallId: cj1,
      judgeOutputText: JSON.stringify({ decision: "pass", issues: [], feedback: "" }),
      review: { decision: "pass", issues: [], feedback: "" },
      isFinalTurn: true, exhaustedBudget: false,
    });

    // Item 2 crashed mid-flight while running
    const i2 = items.get(q2.id)!;
    store.startRunItem(i2);
    const t2 = store.createTurn({ runItemId: i2, turnNo: 1 });
    const a2 = store.startAttempt({ turnId: t2, attemptNo: 1 });
    store.startModelCall({ runId, role: "answer", turnId: t2, attemptId: a2, inputRefs: {} });

    // Emulate a record imported from an earlier process, rather than interrupting this live owner.
    storeConnection(store).prepare("UPDATE runs SET owner_token = NULL WHERE id = ?").run(runId);
    const interrupted = store.markInterruptedRuns();
    assert.deepEqual(interrupted, { runs: 1, runItems: 2, turns: 1, attempts: 1, modelCalls: 1 });
    assert.deepEqual(store.queryOutcomeCounts(runId), { pass: 1, interrupted: 2 });
    assert.equal(store.queryResultTurns(runId).length, 1);
    assert.equal(store.checkIntegrity().ok, true);
  } finally {
    store.close();
  }
});
