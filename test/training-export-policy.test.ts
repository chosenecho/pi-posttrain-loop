import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CotStore } from "../src/cot/store.js";
import { runCotExportWorkflow } from "../src/cot/workflows.js";
import { DataMakerStore } from "../src/sft/store/index.js";
import { defaultMaxSearchCallsForProfile, resolveDefaultSftAnswerTools } from "../src/sft/tools.js";
import { runSftDialogueWorkflow, runSftExportWorkflow } from "../src/sft/workflows.js";
import { ALL_SFT_PROFILES } from "../src/shared/types.js";
import { populateSftExportFixture } from "./fixtures/sft-export.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "training-export-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "main.sqlite");
  const store = new DataMakerStore(dbPath);
  try { populateSftExportFixture(store); } finally { store.close(); }
  return { dir, dbPath };
}

function addReviewedTraces(dbPath: string) {
  const store = new CotStore(dbPath);
  try {
    const runId = store.createCotRun({ writerModel: "fixture", judgeModel: null, config: {}, prompts: {}, skills: [] });
    for (const turn of store.queryCandidateTurns()) {
      const trace = store.startTrace({ cotRunId: runId, ...turn });
      store.completeTrace(trace, { status: "completed", decision: "pass", rewriteCount: 0, reasoning: "固定思考", checks: null, rawOutput: "fixture" });
    }
    store.finishCotRun(runId, "completed");
  } finally { store.close(); }
}

test("sft export writes formal runs to JSONL without touching eval.sqlite", async (t) => {
  const { dir, dbPath } = fixture(t);
  const outPath = join(dir, "train.jsonl");
  const report = await runSftExportWorkflow({ dbPath, outPath });
  const published = readFileSync(outPath, "utf8");
  const manifest = JSON.parse(readFileSync(`${outPath}.manifest.json`, "utf8")) as Record<string, unknown>;
  assert.match(published, /正式1/);
  assert.equal("evalGuard" in manifest, false);
  assert.equal(report.exported, 4);
  assert.equal(manifest.alwaysDeclareSearch, true);
  const lines = published.trim().split("\n").map((line) => JSON.parse(line) as { tools?: unknown[] });
  assert.equal(lines.length, 4);
  for (const sample of lines) {
    assert.ok(Array.isArray(sample.tools) && sample.tools.length >= 1, "every SFT sample should declare web_search by default");
  }

  // Opt-out via alwaysDeclareSearch: false declares tools only on the 1 sample that actually invoked web_search
  const pureOut = join(dir, "train-no-tools.jsonl");
  await runSftExportWorkflow({ dbPath, outPath: pureOut, alwaysDeclareSearch: false });
  const pureLines = readFileSync(pureOut, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { tools?: unknown[] });
  assert.equal(pureLines.filter((sample) => sample.tools !== undefined).length, 1);
  assert.equal(pureLines.filter((sample) => sample.tools === undefined).length, 3);
});

test("cot export writes formal runs to JSONL without touching eval.sqlite", async (t) => {
  const { dir, dbPath } = fixture(t);
  const outPath = join(dir, "train-cot.jsonl");
  addReviewedTraces(dbPath);
  await runCotExportWorkflow({ dbPath, outPath });
  const published = readFileSync(outPath, "utf8");
  const manifest = JSON.parse(readFileSync(`${outPath}.manifest.json`, "utf8")) as Record<string, unknown>;
  assert.match(published, /正式1/);
  assert.match(published, /<think>\\n固定思考\\n<\/think>/);
  assert.equal("evalGuard" in manifest, false);
  assert.equal(manifest.trainSamples, 6);
  const lines = published.trim().split("\n").map((line) => JSON.parse(line) as { tools?: unknown[] });
  assert.equal(lines.length, 6);
  for (const sample of lines) {
    assert.ok(Array.isArray(sample.tools) && sample.tools.length >= 1, "every CoT sample should declare web_search by default");
  }

  // Opt-out via alwaysDeclareSearch: false declares tools only on the 1 turn that actually invoked web_search
  const pureCotOut = join(dir, "train-cot-no-tools.jsonl");
  await runCotExportWorkflow({ dbPath, outPath: pureCotOut, alwaysDeclareSearch: false });
  const pureCotLines = readFileSync(pureCotOut, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { tools?: unknown[] });
  assert.equal(pureCotLines.filter((sample) => sample.tools !== undefined).length, 1);
  assert.equal(pureCotLines.filter((sample) => sample.tools === undefined).length, 5);
});

test("all 7 SFT profiles mount web_search by default with tiered per-turn call caps", () => {
  const dummyClient = {
    execute: async () => ({ text: "", toolSteps: [], toolAttempts: [], durationMs: 0 }),
  };
  const expectedCaps: Record<string, number> = {
    short: 1,
    trap: 1,
    medium: 2,
    long: 2,
    xlong: 2,
    todo: 3,
    clarify: 3,
  };
  for (const profile of ALL_SFT_PROFILES) {
    assert.equal(defaultMaxSearchCallsForProfile(profile), expectedCaps[profile]);
    const deps = resolveDefaultSftAnswerTools({ profile, simulatorClient: dummyClient });
    assert.ok(deps, `profile ${profile} should mount default answer tools`);
    assert.equal(deps.enableSearch, true);
    assert.equal(deps.maxSearchCalls, expectedCaps[profile]);
    assert.ok(typeof deps.webSearchRunner === "function");
  }
});

test("non-SFT (DPO) runs are rejected by SFT export", async (t) => {
  const { dir, dbPath } = fixture(t);
  const outPath = join(dir, "dpo.jsonl");
  await assert.rejects(
    runSftExportWorkflow({ dbPath, outPath, runIds: [5] }),
    /正式训练导出资格/,
  );
  assert.equal(existsSync(outPath), false);
});

test("atomic dialogue workflow marks placeholder judge runs ineligible for formal SFT export", async (t) => {
  const { dir, dbPath } = fixture(t);
  const config = {
    endpoint: { baseUrl: "http://127.0.0.1:1/v1", modelId: "fixture", apiKey: "fixture", contextWindow: 10000 },
    maxTokens: 1000,
    timeoutMs: 1000,
    thinkingLevel: "high" as const,
  };
  const baseOptions = {
    dbPath,
    config,
    questionIds: [1],
    maxTurns: 1,
    maxAttempts: 1,
    enableSearch: false,
    client: {
      execute: async ({ roleId }: { roleId: string }) => ({
        text: roleId === "sft.answer" ? "固定答案" : '{"decision":"pass","issues":[],"feedback":""}',
        toolSteps: [],
        toolAttempts: [],
        durationMs: 0,
      }),
    },
  };

  const formalRun = await runSftDialogueWorkflow(baseOptions);
  assert.equal(formalRun.trainingEnabled, true);
  const formalOut = join(dir, "formal.jsonl");
  await runSftExportWorkflow({
    dbPath,
    runIds: [Number(formalRun.runId)],
    outPath: formalOut,
  });
  assert.equal(existsSync(formalOut), true);

  // Placeholder judge skill produces a run with trainingEnabled = false, rejected by formal export
  const placeholderJudge = join(dir, "placeholder-judge.md");
  writeFileSync(placeholderJudge, "---\nstatus: placeholder\n---\nTODO 占位规则。\n", "utf8");
  const placeholderRun = await runSftDialogueWorkflow({
    ...baseOptions,
    skillOverrides: { qualityJudge: placeholderJudge },
  });
  assert.equal(placeholderRun.trainingEnabled, false);
  await assert.rejects(
    runSftExportWorkflow({
      dbPath,
      runIds: [Number(placeholderRun.runId)],
      outPath: join(dir, "placeholder.jsonl"),
    }),
    /正式训练导出资格/,
  );
});
