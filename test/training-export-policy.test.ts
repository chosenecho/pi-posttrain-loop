import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EvalStore } from "../src/eval/store/index.js";
import { ReasoningStore } from "../src/reasoning/store.js";
import { runReasoningExportWorkflow } from "../src/reasoning/workflows.js";
import { DataMakerStore } from "../src/synth/store/index.js";
import { runSynthExportWorkflow, runSynthJudgeWorkflow } from "../src/synth/workflows.js";
import { isFormalTrainingRun, validateTrainingExportSources } from "../src/synth/training-export-policy.js";
import { storeConnection } from "./fixtures/store-connection.js";
import { populateSynthExportFixture } from "./fixtures/synth-export.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "training-export-policy-"));
  const dbPath = join(dir, "main.sqlite");
  const store = new DataMakerStore(dbPath);
  populateSynthExportFixture(store);
  store.close();
  const reasoning = new ReasoningStore(dbPath);
  const runId = reasoning.createReasoningRun({ writerModel: "fixture", judgeModel: null, config: {}, prompts: {}, skills: [] });
  for (const turn of reasoning.queryCandidateTurns()) {
    const trace = reasoning.startTrace({ reasoningRunId: runId, ...turn });
    reasoning.completeTrace(trace, { status: "completed", decision: "pass", rewriteCount: 0, reasoning: "固定思考", checks: null, rawOutput: "fixture" });
  }
  reasoning.finishReasoningRun(runId, "completed");
  reasoning.close();
  return { dir, dbPath };
}

const exporters = {
  synth: async (dbPath: string, outPath: string, evalDbPath?: string, runIds?: number[]) => runSynthExportWorkflow({ dbPath, outPath, evalDbPath, runIds }),
  cot: async (dbPath: string, outPath: string, evalDbPath?: string, runIds?: number[]) => (await runReasoningExportWorkflow({ dbPath, outPath, evalDbPath, runIds })).export as Record<string, unknown>,
};

for (const [name, exporter] of Object.entries(exporters)) {
  test(`${name} formal export records evidence and a default publication manifest`, async () => {
    const { dir, dbPath } = fixture();
    try {
      const out = join(dir, "train.jsonl");
      const report = await exporter(dbPath, out);
      assert.equal(report.artifactType, "sft_training_dataset");
      assert.equal(report.evalGuard, "not_configured");
      assert.equal(typeof (report.eligibility as Record<string, unknown>).sourceIdentitySha256, "string");
      assert.ok(JSON.parse(readFileSync(`${out}.manifest.json`, "utf8")).publication.files.length);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  for (const fault of ["missing", "corrupt", "unsupported", "leak", "unassigned"] as const) {
    test(`${name} rejects ${fault} before replacing outputs or writing review files`, async () => {
      const { dir, dbPath } = fixture();
      try {
        const out = join(dir, "train.jsonl");
        const evalDbPath = join(dir, "evaluation.sqlite");
        writeFileSync(out, "previous complete output");
        if (fault === "corrupt") writeFileSync(evalDbPath, "not sqlite");
        if (fault === "unsupported" || fault === "leak") {
          const evalStore = new EvalStore(evalDbPath);
          if (fault === "unsupported") storeConnection(evalStore).prepare("UPDATE eval_meta SET value='999' WHERE key='schema_version'").run();
          else storeConnection(evalStore).prepare("INSERT INTO source_materials (video_key, video_id, content, content_sha256, part_count, split_snapshot, imported_at) VALUES ('BV_ORACLE_A','BV_ORACLE_A','x','x',1,'test','fixture')").run();
          evalStore.close();
        }
        if (fault === "unassigned") {
          const source = new DataMakerStore(dbPath);
          storeConnection(source).exec("DROP TRIGGER IF EXISTS trg_video_splits_no_delete");
          // Simulate an old source with no persistent partition records.
          for (const row of storeConnection(source).prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='video_splits'").all()) storeConnection(source).exec(`DROP TRIGGER ${row.name}`);
          storeConnection(source).exec("DELETE FROM video_splits WHERE split='train'");
          source.close();
        }
        await assert.rejects(exporter(dbPath, out, fault === "unassigned" ? undefined : evalDbPath));
        assert.equal(readFileSync(out, "utf8"), "previous complete output");
        assert.equal(existsSync(`${out}.manifest.json`), false);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }

  test(`${name} explicit runs preserve formal requirements`, async () => {
    const { dir, dbPath } = fixture();
    try {
      for (const runId of [1, 4, 5]) await assert.rejects(exporter(dbPath, join(dir, `bad-${runId}.jsonl`), undefined, [runId]), /正式训练导出资格/);
      assert.equal(existsSync(join(dir, "bad-1.jsonl")), false);
      const report = await exporter(dbPath, join(dir, "formal.jsonl"), undefined, [3]);
      assert.equal(report.artifactType, "sft_training_dataset");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test("formal policy excludes incomplete, imported, demo and explicit unknown modes", () => {
  const run = { id: 1, kind: "answer_judge", status: "completed", exportPolicy: { training_enabled: true } };
  assert.ok(isFormalTrainingRun(run));
  for (const change of [{ status: "running" }, { status: "error" }, { importKey: "legacy" }, { config: { mode: "demo" } }, { config: { mode: "offline" } }]) assert.equal(isFormalTrainingRun({ ...run, ...change }), false);
  assert.throws(() => validateTrainingExportSources({ runs: [run], sources: [{ runId: 1, materialId: 2, videoKey: "video", split: "dpo" }], evalVideoKeys: new Set() }), /持久分区/);
});

test("DPO remains a candidate pool artifact instead of formal SFT", async () => {
  const { dir, dbPath } = fixture();
  try {
    const report = await runSynthExportWorkflow({ dbPath, outPath: join(dir, "dpo.jsonl"), runIds: [5], split: "dpo", evalDbPath: join(dir, "absent.sqlite") });
    assert.equal(report.artifactType, "dpo_candidate_pool");
    assert.equal(report.trainSamples, 1);
    assert.equal(report.evalGuard, "not_applicable");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const [name, exporter] of Object.entries(exporters)) {
  test(`${name} default manifest is included in the output conflict plan`, async () => {
    const { dir, dbPath } = fixture();
    try {
      const outPath = join(dir, "train.jsonl");
      const valOutPath = `${outPath}.manifest.json`;
      writeFileSync(outPath, "old train");
      writeFileSync(valOutPath, "old validation");
      if (name === "synth") await assert.rejects(runSynthExportWorkflow({ dbPath, outPath, valOutPath, valRatio: 0.5 }), /output_path_conflict/);
      else await assert.rejects(runReasoningExportWorkflow({ dbPath, outPath, valOutPath, valRatio: 0.5 }), /output_path_conflict/);
      assert.equal(readFileSync(outPath, "utf8"), "old train");
      assert.equal(readFileSync(valOutPath, "utf8"), "old validation");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test("attached judge exports share training guards while informal outputs retain review identity", async () => {
  const { dir, dbPath } = fixture();
  try {
    const config = { baseUrl: "http://127.0.0.1:1/v1", modelId: "fixture", apiKey: "fixture", maxTokens: 1000, contextWindow: 10000, timeoutMs: 1000 };
    const options = { dbPath, config, questionIds: [1], maxTurns: 1, maxAttempts: 1, enableSearch: false,
      runRole: async ({ role }: { role: string }) => role === "answer" ? "固定答案" : '{"decision":"pass","issues":[],"feedback":""}' };
    const formalOut = join(dir, "formal-attached.jsonl");
    await assert.rejects(runSynthJudgeWorkflow({ ...options, exportPath: formalOut, evalDbPath: join(dir, "missing.sqlite") }), /评测库不存在/);
    assert.equal(existsSync(formalOut), false);
    const reviewOut = join(dir, "review-attached.jsonl");
    const report = await runSynthJudgeWorkflow({ ...options, noSkill: true, exportPath: reviewOut });
    assert.equal((report.export as Record<string, unknown>).artifactType, "review_dataset");
    assert.equal(JSON.parse(readFileSync(`${reviewOut}.manifest.json`, "utf8")).artifactType, "review_dataset");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CoT export validation precedes optional review writing and respects cancellation", async () => {
  const { dir, dbPath } = fixture();
  try {
    const outPath = join(dir, "cot.jsonl");
    const reviewMdPath = join(dir, "review.md");
    await assert.rejects(runReasoningExportWorkflow({ dbPath, outPath, reviewMdPath, evalDbPath: join(dir, "missing.sqlite") }));
    assert.equal(existsSync(reviewMdPath), false);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(runReasoningExportWorkflow({ dbPath, outPath, signal: controller.signal }), /operation_aborted/);
    assert.equal(existsSync(outPath), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
