import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { batchSpecHash } from "../src/eval/batch-spec.js";
import { resolveEvaluationSpec, type EvaluationSpecOverrides } from "../src/eval/evaluation-spec.js";
import { buildEvalReport, renderEvalReportMarkdown } from "../src/eval/report.js";
import { EvalStore } from "../src/eval/store/index.js";

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "eval-report-selection-"));
  const store = new EvalStore(join(dir, "eval.sqlite"));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { suite } = store.freezeSuite({ name: "selection", sha256: "d".repeat(64), manifest: {}, items: [{
    itemKey: "q", videoKey: "v", probeType: "answer", messages: [
      { role: "user", content: "question" }, { role: "assistant", content: "reference" },
    ], rubrics: [],
  }] });
  const items = store.listSuiteItems(suite.id);
  function run(overrides: Partial<EvaluationSpecOverrides> = {}, legacy = false, graderModelId = "judge") {
    const requested = { candidate: "base", modelId: "model", baseUrl: "http://fixture.invalid/v1", ...overrides };
    const spec = resolveEvaluationSpec({ suite, items, requested, environment: {} });
    const id = store.createEvalRun({ suiteId: suite.id, candidate: spec.candidate, model: spec.modelId,
      historyMode: spec.historyMode, systemPrompt: spec.systemPrompt ?? undefined,
      config: { evaluationSpec: spec } });
    const predictionId = store.saveEvalPrediction({ evalRunId: id, suiteItemId: items[0]!.id, turnNo: 1,
      input: {}, outputText: "answer" });
    store.saveEvalScore({ predictionId, graderModel: "judge", score: 90, behaviorOk: true,
      hallucinationHits: 0, stance: 2, keyPointCoverage: 1, forbiddenHits: 0, failureSignalHits: 0, style: 2, detail: {} });
    const gradingSpec = { version: 1, graderModelId, contractVersion: "holistic/v1" };
    const score = store.listEvalScores(id)[0]!;
    const batch = store.beginBatch({ kind: "grading", objectId: id, spec: gradingSpec,
      specHash: batchSpecHash(gradingSpec), inputHash: store.getBatchInputHash("grading", id, [predictionId]), targetIds: [predictionId] });
    store.saveBatchResult({ batchId: batch.id, targetId: predictionId, stage: "score", data: { ...score } });
    store.publishBatch(batch.id);
    if (legacy) {
      const db = new DatabaseSync(join(dir, "eval.sqlite"));
      try { db.prepare("UPDATE eval_runs SET config_json='{}' WHERE id=?").run(id); }
      finally { db.close(); }
    }
    return { id, spec };
  }
  return { store, suite, items, run };
}

test("automatic latest selects repeated identical conditions and skips runs without grading history", t => {
  const f = fixture(t);
  f.run();
  const latest = f.run();
  f.store.createEvalRun({ suiteId: f.suite.id, candidate: "base", model: "ungraded", historyMode: "self" });
  assert.deepEqual(buildEvalReport({ evalStore: f.store }).entries.map(entry => entry.evalRunId), [latest.id]);
});

for (const overrides of [{ historyMode: "self" as const }, { temperature: 1.2 },
  { systemPrompt: "different prompt" }, { modelId: "other-model" }, { maxTokens: 123 }]) {
  test(`automatic latest requires pinned runs for changed conditions ${JSON.stringify(overrides)}`, t => {
    const f = fixture(t);
    f.run();
    const changed = f.run(overrides);
    assert.throws(() => buildEvalReport({ evalStore: f.store }), /comparison_selection_ambiguous/);
    assert.equal(buildEvalReport({ evalStore: f.store, runIds: [changed.id] }).entries[0]!.evalRunId, changed.id);
    if (overrides.historyMode) {
      assert.equal(buildEvalReport({ evalStore: f.store, historyMode: "self" }).entries[0]!.evalRunId, changed.id);
    }
  });
}

test("automatic latest does not silently choose between different published grader protocols", t => {
  const f = fixture(t);
  f.run();
  const invalidated = f.run();
  f.store.saveEvalPrediction({ evalRunId: invalidated.id, suiteItemId: f.items[0]!.id, turnNo: 1,
    input: {}, outputText: "changed answer" });
  f.run({}, false, "different-judge");
  assert.throws(() => buildEvalReport({ evalStore: f.store }), /comparison_selection_ambiguous/);
});

test("unknown legacy conditions cannot be silently collapsed into a latest run", t => {
  const f = fixture(t);
  f.run({}, true);
  f.run({}, true);
  assert.throws(() => buildEvalReport({ evalStore: f.store }), /comparison_selection_ambiguous/);
});

test("explicit comparisons reject multiple runs per candidate rather than finding an arbitrary baseline", t => {
  const f = fixture(t);
  const first = f.run();
  const second = f.run();
  assert.throws(() => buildEvalReport({ evalStore: f.store, runIds: [first.id, second.id], baselineCandidate: "base" }),
    /comparison_selection_ambiguous/);
  assert.equal(buildEvalReport({ evalStore: f.store, runIds: [first.id, second.id] }).entries.length, 2);
});

test("candidate model differences remain comparable and prompt and sampling differences are displayed", t => {
  const f = fixture(t);
  const base = f.run();
  const target = f.run({ candidate: "target", modelId: "other-model", temperature: 1.2,
    maxTokens: 123, systemPrompt: "custom\nprompt ```" });
  const report = buildEvalReport({ evalStore: f.store, baselineCandidate: "base" });
  assert.notEqual(base.spec.hash, target.spec.hash);
  assert.equal(report.comparisons[0]!.comparisonStatus, "comparable");
  assert.equal(report.comparisons[0]!.sharedItems, 1);
  const markdown = renderEvalReportMarkdown(report);
  assert.match(markdown, /"temperature": 1.2/);
  assert.match(markdown, /"maxTokens": 123/);
  assert.match(markdown, /custom\\nprompt/);
  assert.ok(markdown.includes("\\u0060\\u0060\\u0060"));
});

test("a hash-valid spec for a different suite is rejected by reporting", t => {
  const f = fixture(t);
  const { spec } = f.run();
  const { suite } = f.store.freezeSuite({ name: "another", sha256: "a".repeat(64), manifest: {}, items: [] });
  const invalid = f.store.createEvalRun({ suiteId: suite.id, candidate: spec.candidate, model: spec.modelId,
    historyMode: spec.historyMode, config: { evaluationSpec: spec } });
  assert.throws(() => buildEvalReport({ evalStore: f.store, runIds: [invalid] }), /evaluation_spec_invalid/);
});
