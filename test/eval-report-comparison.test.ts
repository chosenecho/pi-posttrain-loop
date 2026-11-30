import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { batchSpecHash } from "../src/eval/batch-spec.js";
import { resolveEvaluationSpec } from "../src/eval/evaluation-spec.js";
import { buildEvalReport, renderEvalReportMarkdown } from "../src/eval/report.js";
import { EvalStore, type EvalHistoryMode } from "../src/eval/store/index.js";

function fixture(t: test.TestContext, turnCounts = [1, 1]) {
  const dir = mkdtempSync(join(tmpdir(), "eval-report-comparison-"));
  const store = new EvalStore(join(dir, "eval.sqlite"));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { suite } = store.freezeSuite({
    name: "comparison", sha256: "c".repeat(64), manifest: {},
    items: turnCounts.map((count, index) => ({
      itemKey: `q${index + 1}`, videoKey: `v${index + 1}`, probeType: "answer" as const, difficulty: "hard" as const,
      messages: Array.from({ length: count }, (_, turn) => [
        { role: "user" as const, content: `question ${index + 1}/${turn + 1}` },
        { role: "assistant" as const, content: "reference" },
      ]).flat(),
      rubrics: [],
    })),
  });
  const items = store.listSuiteItems(suite.id);
  function run(candidate: string, indices: number[], historyMode: EvalHistoryMode = "gold") {
    const spec = resolveEvaluationSpec({ suite, items, requested: {
      candidate, modelId: candidate, baseUrl: "http://fixture.invalid/v1", historyMode,
      itemIds: indices.map(index => items[index]!.id),
    }, environment: {} });
    return store.createEvalRun({ suiteId: suite.id, candidate, model: candidate, historyMode, config: { evaluationSpec: spec } });
  }
  function score(runId: number, item: number, turn: number, value: number, behaviorOk = true, hallucinationHits = 0, error?: string) {
    const predictionId = store.saveEvalPrediction({ evalRunId: runId, suiteItemId: items[item]!.id, turnNo: turn,
      input: {}, outputText: "answer", error });
    store.saveEvalScore({ predictionId, graderModel: "judge", score: value, behaviorOk, hallucinationHits,
      stance: 2, keyPointCoverage: 1, forbiddenHits: 0, failureSignalHits: 0, style: 2, detail: {} });
  }
  function publish(runId: number, graderModelId = "same-judge") {
    if (store.getBatchState("grading", runId).published) return;
    const scores = store.listEvalScores(runId);
    const ids = scores.map(score => score.predictionId);
    if (!ids.length) return;
    const spec = { version: 1, graderModelId, graderPrompt: "prompt" };
    const batch = store.beginBatch({ kind: "grading", objectId: runId, spec, specHash: batchSpecHash(spec),
      inputHash: store.getBatchInputHash("grading", runId, ids), targetIds: ids });
    for (const score of scores) store.saveBatchResult({ batchId: batch.id, targetId: score.predictionId, stage: "score", data: { ...score } });
    store.publishBatch(batch.id);
  }
  function report(base: number, target: number) {
    publish(base);
    publish(target);
    return buildEvalReport({ evalStore: store, runIds: [base, target], baselineCandidate: "base" });
  }
  return { store, suite, items, run, score, publish, report };
}

test("pairwise score, behavior and hallucination differences use only common complete items", t => {
  const f = fixture(t);
  const base = f.run("base", [0]);
  const target = f.run("target", [0, 1]);
  f.score(base, 0, 1, 90);
  f.score(target, 0, 1, 90);
  f.score(target, 1, 1, 10, false, 1);
  const report = f.report(base, target);
  const comparison = report.comparisons[0]!;
  assert.deepEqual([comparison.sharedItems, comparison.ties, comparison.deltaMeanItemScore,
    comparison.deltaBehaviorPassRate, comparison.deltaHallucinationRate], [1, 1, 0, 0, 0]);
  assert.equal(report.entries[0]!.totalItems, 1);
  assert.equal(report.entries[0]!.totalTurns, 1);
  assert.equal(report.entries[0]!.suiteTotalItems, 2);
  assert.equal(report.entries[0]!.suiteTotalTurns, 2);
});

test("partially scored multi-turn items are counted separately and excluded from official metrics", t => {
  const f = fixture(t, [2, 1]);
  const base = f.run("base", [0, 1]);
  const target = f.run("target", [0, 1]);
  f.score(base, 0, 1, 10, false, 1);
  f.score(base, 1, 1, 80);
  f.score(target, 0, 1, 90);
  f.score(target, 0, 2, 90);
  f.score(target, 1, 1, 80);
  const report = f.report(base, target);
  assert.deepEqual(report.entries.map(e => [e.completeScoredItems, e.partialScoredItems, e.meanItemScore]), [
    [1, 1, 80], [2, 0, 85],
  ]);
  assert.deepEqual([report.comparisons[0]!.sharedItems, report.comparisons[0]!.deltaMeanItemScore,
    report.comparisons[0]!.deltaBehaviorPassRate, report.comparisons[0]!.deltaHallucinationRate], [1, 0, 0, 0]);
  assert.match(renderEvalReportMarkdown(report), /排除部分评分题：基线 1，目标 0/);
});

test("empty complete intersection has explicit status and nullable differences", t => {
  const f = fixture(t);
  const base = f.run("base", [0]);
  const target = f.run("target", [1]);
  f.score(base, 0, 1, 90);
  f.score(target, 1, 1, 10);
  const report = f.report(base, target);
  const c = report.comparisons[0]!;
  assert.deepEqual([c.comparisonStatus, c.sharedItems, c.wins, c.ties, c.losses,
    c.deltaMeanItemScore, c.deltaBehaviorPassRate, c.deltaHallucinationRate],
    ["no_common_complete_items", 0, 0, 0, 0, null, null, null]);
  assert.match(renderEvalReportMarkdown(report), /暂无共同完整评分题/);
});

test("comparison rejects different dialogue history modes", t => {
  const f = fixture(t);
  const base = f.run("base", [0]);
  const target = f.run("target", [0], "self");
  assert.throws(() => f.report(base, target), /comparison_spec_conflict/);
});

test("missing legacy evaluation scope stays unknown and is excluded from formal comparisons", t => {
  const f = fixture(t);
  const base = f.store.createEvalRun({ suiteId: f.suite.id, candidate: "base", model: "old", historyMode: "gold" });
  const target = f.run("target", [0]);
  f.score(target, 0, 1, 90);
  const report = f.report(base, target);
  const legacy = report.entries.find(e => e.evalRunId === base)!;
  assert.deepEqual([legacy.selectionStatus, legacy.totalItems, legacy.totalTurns, legacy.suiteTotalItems],
    ["legacy_unknown", null, null, 2]);
  assert.equal(report.comparisons[0]!.comparisonStatus, "legacy_spec_incomplete");
  assert.equal(report.comparisons[0]!.deltaMeanItemScore, null);
  assert.match(renderEvalReportMarkdown(report), /范围未知/);
});

test("differences retain precision before formatting and use item and turn denominators", t => {
  const f = fixture(t, [3, 1, 2]);
  const base = f.run("base", [0, 1, 2]);
  const target = f.run("target", [0, 1, 2]);
  for (const [runId, values] of [[base, [0, 0, 1]], [target, [0, 0, 2]]] as const) {
    values.forEach((value, i) => f.score(runId, 0, i + 1, value));
    f.score(runId, 1, 1, 90, runId === base, runId === base ? 0 : 1);
    f.score(runId, 2, 1, 90);
    f.score(runId, 2, 2, 90);
  }
  const comparison = f.report(base, target).comparisons[0]!;
  assert.equal(comparison.deltaMeanItemScore, 0.11);
  assert.equal(comparison.deltaBehaviorPassRate, -0.3333);
  assert.equal(comparison.deltaHallucinationRate, 0.1667);
});

test("unverified legacy grading remains historical even with a valid evaluation scope", t => {
  const f = fixture(t);
  const base = f.run("base", [0]);
  const target = f.run("target", [0]);
  f.score(base, 0, 1, 90);
  f.score(target, 0, 1, 90);
  const report = buildEvalReport({ evalStore: f.store, runIds: [base, target], baselineCandidate: "base" });
  assert.equal(report.entries[0]!.meanItemScore, 90);
  assert.equal(report.entries[0]!.gradingStatus, "legacy_unverified");
  assert.equal(report.comparisons[0]!.comparisonStatus, "grading_unavailable");
  assert.equal(report.comparisons[0]!.deltaMeanItemScore, null);
});

test("different published grader specifications require an explicit research comparison", t => {
  const f = fixture(t);
  const base = f.run("base", [0]);
  const target = f.run("target", [0]);
  f.score(base, 0, 1, 90);
  f.score(target, 0, 1, 80);
  f.publish(base, "judge-A");
  f.publish(target, "judge-B");
  const options = { evalStore: f.store, runIds: [base, target], baselineCandidate: "base" };
  const report = buildEvalReport(options);
  assert.equal(report.comparisons[0]!.comparisonStatus, "grading_spec_conflict");
  assert.equal(report.comparisons[0]!.deltaMeanItemScore, null);
  const research = buildEvalReport({ ...options, allowGraderMismatch: true });
  assert.equal(research.comparisons[0]!.comparisonStatus, "comparable");
  assert.equal(research.comparisons[0]!.graderSpecMismatch, true);
  assert.equal(research.comparisons[0]!.deltaMeanItemScore, -10);
  assert.match(renderEvalReportMarkdown(research), /裁判规格不同/);
});

test("item averages are not rounded before calculating the comparison difference", t => {
  const f = fixture(t, [3]);
  const base = f.run("base", [0]);
  const target = f.run("target", [0]);
  for (const [runId, last] of [[base, 1], [target, 2]] as const) {
    f.score(runId, 0, 1, 0);
    f.score(runId, 0, 2, 0);
    f.score(runId, 0, 3, last);
  }
  assert.equal(f.report(base, target).comparisons[0]!.deltaMeanItemScore, 0.33);
});

test("a pending regrade shows the published scores and pending batch without mixing results", t => {
  const f = fixture(t);
  const base = f.run("base", [0, 1]);
  f.score(base, 0, 1, 90);
  f.score(base, 1, 1, 90);
  f.publish(base);
  const ids = f.store.listEvalPredictions(base).map(prediction => prediction.id);
  const spec = { graderModelId: "new" };
  const pending = f.store.beginBatch({ kind: "grading", objectId: base, spec,
    specHash: batchSpecHash(spec), inputHash: f.store.getBatchInputHash("grading", base, ids), targetIds: ids });
  f.store.saveBatchResult({ batchId: pending.id, targetId: ids[0]!, stage: "score", data: { score: 10, behaviorOk: false } });
  const report = buildEvalReport({ evalStore: f.store });
  assert.equal(report.entries[0]!.meanItemScore, 90);
  assert.equal(report.entries[0]!.gradingStatus, "verified");
  assert.equal(report.entries[0]!.pendingGradingBatch?.id, pending.id);
  assert.match(renderEvalReportMarkdown(report), /待完成/);
});

test("the first incomplete grading batch is visible with unavailable formal scores", t => {
  const f = fixture(t);
  const runId = f.run("base", [0, 1]);
  const ids = f.items.map(item => f.store.saveEvalPrediction({ evalRunId: runId, suiteItemId: item.id,
    turnNo: 1, input: {}, outputText: "answer" }));
  const spec = { graderModelId: "judge" };
  const pending = f.store.beginBatch({ kind: "grading", objectId: runId, spec,
    specHash: batchSpecHash(spec), inputHash: f.store.getBatchInputHash("grading", runId, ids), targetIds: ids });
  f.store.saveBatchResult({ batchId: pending.id, targetId: ids[0]!, stage: "score", data: { score: 10, behaviorOk: false } });
  const report = buildEvalReport({ evalStore: f.store });
  assert.equal(report.entries.length, 1);
  assert.equal(report.entries[0]!.gradingStatus, "unavailable");
  const jsonEntry = JSON.parse(JSON.stringify(report)).entries[0];
  assert.deepEqual([jsonEntry.meanItemScore, jsonEntry.meanTurnScore, jsonEntry.itemBehaviorPassRate,
    jsonEntry.turnBehaviorPassRate, jsonEntry.hallucinationRate, jsonEntry.meanStyle],
    [null, null, null, null, null, null]);
  assert.equal(report.entries[0]!.completeScoredItems, 0);
  assert.equal(report.entries[0]!.pendingGradingBatch?.id, pending.id);
  assert.doesNotMatch(renderEvalReportMarkdown(report), /\*\*0\*\*/);
});

test("published grades become unavailable when a prediction changes", t => {
  const f = fixture(t);
  const runId = f.run("base", [0]);
  f.score(runId, 0, 1, 90);
  f.publish(runId);
  f.store.saveEvalPrediction({ evalRunId: runId, suiteItemId: f.items[0]!.id, turnNo: 1,
    input: {}, outputText: "changed answer" });
  const report = buildEvalReport({ evalStore: f.store });
  assert.equal(report.entries.length, 1);
  assert.equal(report.entries[0]!.gradingStatus, "unavailable");
  const jsonEntry = JSON.parse(JSON.stringify(report)).entries[0];
  assert.deepEqual([jsonEntry.meanItemScore, jsonEntry.meanTurnScore, jsonEntry.itemBehaviorPassRate,
    jsonEntry.turnBehaviorPassRate, jsonEntry.hallucinationRate, jsonEntry.meanStyle],
    [null, null, null, null, null, null]);
  assert.equal(report.entries[0]!.gradingBatch, null);
  assert.equal(report.entries[0]!.completeScoredItems, 0);
});
