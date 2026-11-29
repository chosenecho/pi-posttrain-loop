import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DataMakerStore } from "../src/synth/store/index.js";
import { runSynthBatchWorkflow, runSynthJudgeWorkflow, runSynthExportWorkflow } from "../src/synth/workflows.js";
import { ReasoningStore } from "../src/reasoning/store.js";
import { writeReasoningReviewFile, writeReasoningExportFiles, runReasoningExportWorkflow, runReasoningBackfillWorkflow } from "../src/reasoning/workflows.js";

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "output-plan-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "main.sqlite");
  const store = new DataMakerStore(dbPath);
  store.close();
  return { dir, dbPath };
}

test("backfill protects its skill input before any writer task", async (t) => {
  const { dir, dbPath } = await fixture(t);
  const writerSkillPath = join(dir, "writer-skill.md");
  await writeFile(writerSkillPath, "preserved skill");
  await assert.rejects(runReasoningBackfillWorkflow({
    dbPath, writerSkillPath, reviewMdPath: writerSkillPath, env: {},
  }), /output_path_conflict/);
  assert.equal(await readFile(writerSkillPath, "utf8"), "preserved skill");
});

test("synth generation with export protects database before preparing model work", async (t) => {
  const { dbPath } = await fixture(t);
  const before = await readFile(dbPath);
  await assert.rejects(runSynthBatchWorkflow({ dbPath, exportPath: dbPath }), /output_path_conflict/);
  await assert.rejects(runSynthJudgeWorkflow({ dbPath, exportPath: `${dbPath}-wal` }), /output_path_conflict/);
  assert.deepEqual(await readFile(dbPath), before);
});

test("standalone reasoning writers protect their source database", async (t) => {
  const { dir, dbPath } = await fixture(t);
  const store = new ReasoningStore(dbPath);
  try {
    await assert.rejects(writeReasoningReviewFile(store, dbPath), /output_path_conflict/);
    await assert.rejects(writeReasoningExportFiles(store, {
      dbPath, queryOptions: {}, outPath: join(dir, "samples.jsonl"), manifestPath: dbPath,
    }), /output_path_conflict/);
  } finally { store.close(); }
});

test("backfill rejects conflicting outputs before opening a writer or calling a model", async (t) => {
  const { dir, dbPath } = await fixture(t);
  const before = await readFile(dbPath);
  const outPath = join(dir, "samples.jsonl");
  let modelCalls = 0;
  const server = createServer((_request, response) => {
    modelCalls++;
    response.writeHead(500).end("model must not start");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done, reject) => server.close((error) => error ? reject(error) : done())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  await assert.rejects(runReasoningBackfillWorkflow({
    dbPath, exportOutPath: outPath, valOutPath: outPath, valRatio: 0.2,
    env: { LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`, LLM_MODEL: "unused", LLM_API_KEY: "EMPTY" },
  }), /output_path_conflict/);
  assert.equal(modelCalls, 0);
  assert.deepEqual(await readFile(dbPath), before);
});

test("reasoning validates all outputs before writing its review", async (t) => {
  const { dir, dbPath } = await fixture(t);
  const reviewMdPath = join(dir, "review.md");
  await writeFile(reviewMdPath, "preserved review");
  const outPath = join(dir, "samples.jsonl");
  await assert.rejects(runReasoningExportWorkflow({ dbPath, reviewMdPath, outPath, valOutPath: outPath, valRatio: 0.2 }), /output_path_conflict/);
  assert.equal(await readFile(reviewMdPath, "utf8"), "preserved review");
});

test("synth rejects train=val before changing existing output or database", async (t) => {
  const { dir, dbPath } = await fixture(t);
  const outPath = join(dir, "samples.jsonl");
  await writeFile(outPath, "preserved output");
  const before = await readFile(dbPath);
  await assert.rejects(runSynthExportWorkflow({ dbPath, outPath, valOutPath: outPath, valRatio: 0.2 }), /output_path_conflict/);
  assert.equal(await readFile(outPath, "utf8"), "preserved output");
  assert.deepEqual(await readFile(dbPath), before);
});
