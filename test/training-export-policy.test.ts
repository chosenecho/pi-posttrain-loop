import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { EvalStore } from "../src/eval/store/index.js";
import { ReasoningStore } from "../src/reasoning/store.js";
import { runReasoningExportWorkflow } from "../src/reasoning/workflows.js";
import { DataMakerStore } from "../src/synth/store/index.js";
import { runSynthExportWorkflow, runSynthJudgeWorkflow } from "../src/synth/workflows.js";
import { populateSynthExportFixture } from "./fixtures/synth-export.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "training-export-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "main.sqlite");
  const store = new DataMakerStore(dbPath);
  try { populateSynthExportFixture(store); } finally { store.close(); }
  const evalDbPath = join(dir, "eval.sqlite");
  new EvalStore(evalDbPath).close();
  return { dir, dbPath, evalDbPath };
}

function addReviewedTraces(dbPath: string) {
  const store = new ReasoningStore(dbPath);
  try {
    const runId = store.createReasoningRun({ writerModel: "fixture", judgeModel: null, config: {}, prompts: {}, skills: [] });
    for (const turn of store.queryCandidateTurns()) {
      const trace = store.startTrace({ reasoningRunId: runId, ...turn });
      store.completeTrace(trace, { status: "completed", decision: "pass", rewriteCount: 0, reasoning: "固定思考", checks: null, rawOutput: "fixture" });
    }
    store.finishReasoningRun(runId, "completed");
  } finally { store.close(); }
}

for (const kind of ["synth", "cot"] as const) {
  test(`${kind} formal export preserves its last publication when a video enters evaluation`, async (t) => {
    const { dir, dbPath, evalDbPath } = fixture(t);
    const outPath = join(dir, "train.jsonl");
    const options = { dbPath, outPath, evalDbPath };
    if (kind === "cot") addReviewedTraces(dbPath);
    const publish = () => kind === "cot" ? runReasoningExportWorkflow(options) : runSynthExportWorkflow(options);
    await publish();
    const published = readFileSync(outPath, "utf8");
    const manifest = readFileSync(`${outPath}.manifest.json`, "utf8");
    assert.match(published, /正式1/);
    assert.equal(JSON.parse(manifest).artifactType, "sft_training_dataset");
    assert.equal(JSON.parse(manifest).evalGuard, "checked");

    const evalStore = new EvalStore(evalDbPath);
    try {
      evalStore.insertSourceMaterial({ videoKey: "BV_ORACLE_A", videoId: "BV_ORACLE_A", content: "评测题", partCount: 1, splitSnapshot: "test" });
    } finally { evalStore.close(); }
    await assert.rejects(publish, /泄漏.*BV_ORACLE_A/);
    assert.equal(readFileSync(outPath, "utf8"), published);
    assert.equal(readFileSync(`${outPath}.manifest.json`, "utf8"), manifest);
  });
}

test("a DPO run can be published as a candidate pool and is rejected by formal SFT export", async (t) => {
  const { dir, dbPath, evalDbPath } = fixture(t);
  const outPath = join(dir, "dpo.jsonl");
  const options = { dbPath, outPath, evalDbPath, runIds: [5] };
  await assert.rejects(runSynthExportWorkflow(options), /正式训练导出资格/);
  assert.equal(existsSync(outPath), false);
  const report = await runSynthExportWorkflow({ ...options, split: "dpo" });
  assert.equal(report.artifactType, "dpo_candidate_pool");
  assert.equal(report.trainSamples, 1);
});

test("attached judge exports require their configured evaluation database while review output remains available", async (t) => {
  const { dir, dbPath } = fixture(t);
  const config = { baseUrl: "http://127.0.0.1:1/v1", modelId: "fixture", apiKey: "fixture", maxTokens: 1000, contextWindow: 10000, timeoutMs: 1000 };
  const options = { dbPath, config, questionIds: [1], maxTurns: 1, maxAttempts: 1, enableSearch: false,
    runRole: async ({ role }: { role: string }) => role === "answer" ? "固定答案" : '{"decision":"pass","issues":[],"feedback":""}' };
  const formalOut = join(dir, "formal.jsonl");
  await assert.rejects(runSynthJudgeWorkflow({ ...options, exportPath: formalOut, evalDbPath: join(dir, "missing.sqlite") }), /评测库不存在/);
  assert.equal(existsSync(formalOut), false);
  const reviewOut = join(dir, "review.jsonl");
  await runSynthJudgeWorkflow({ ...options, noSkill: true, exportPath: reviewOut });
  assert.equal(JSON.parse(readFileSync(`${reviewOut}.manifest.json`, "utf8")).artifactType, "review_dataset");
});
