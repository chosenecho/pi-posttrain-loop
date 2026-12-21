import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runCotBackfillWorkflow, runCotExportWorkflow } from "../src/cot/workflows.js";
import { CotStore } from "../src/cot/store.js";
import type { PiClient, PiRequest } from "../src/engine/index.js";
import { ordinary, recipe, rejudge } from "../src/sft/production/recipe.js";
import { job, openStore } from "../src/sft/production/store.js";
import { produce } from "../src/sft/production/workflow.js";

function mock(reply: (req: PiRequest) => unknown): PiClient {
  return {
    async execute(req) {
      const value = reply(req);
      return { text: typeof value === "string" ? value : JSON.stringify(value),
        toolSteps: [], toolAttempts: [], durationMs: 0 };
    },
  };
}

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "cot-combo-"));
  const dbPath = join(dir, "work.sqlite");
  const outPath = join(dir, "train.jsonl");
  const env = process.env;
  process.env = { ...env, LLM_BASE_URL: "https://mock.invalid/v1", LLM_MODEL: "mock", LLM_API_KEY: "mock" };
  t.after(() => {
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });

  const secret = "仅转录原文可见";
  const base = await recipe(ordinary, 1, 2);
  async function sft(review = false) {
    const handle = openStore(dbPath);
    try {
      return await produce({
        store: handle.store, materials: [job({ source: "synthetic", text: secret })],
        concurrency: 1, model: "mock", recipe: review ? rejudge(base, base) : base,
        client: mock(({ roleId, input }) => {
          if (roleId === "production.question") return { questions: ["甲"] };
          if (roleId === "production.followup") return { question: "乙" };
          if (roleId === "production.answer") return input.question + "答";
          return { decision: "pass", feedback: "准确" };
        }),
      });
    } finally {
      handle.close();
    }
  }
  await sft();
  const calls: PiRequest[] = [];
  function client(label: string, drop = false) {
    return mock(req => {
      calls.push(req);
      if (req.roleId === "cot.writer") return label + String(req.input.question);
      return drop ? { decision: "drop", issues: ["依据不足"], feedback: "淘汰" }
        : { decision: "pass", issues: [], feedback: "" };
    });
  }
  const options = { dbPath, onlyMissing: true, concurrency: 1, callMaxAttempts: 1, format: "reasoning_content" as const };
  const manifest = () => JSON.parse(readFileSync(outPath + ".manifest.json", "utf8"));
  const samples = () => readFileSync(outPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line).messages);
  return { options, outPath, client, calls, secret, manifest, samples, sft };
}

test("增量随批导出只合并同组合历史，独立导出仍取跨组合最新通过轮次", async t => {
  const { options, client, outPath, manifest, samples } = await setup(t);
  await runCotBackfillWorkflow({ ...options, client: client("A") });
  const b = { ...options, maxChars: 701, exportOutPath: outPath };
  await runCotBackfillWorkflow({ ...b, limit: 1, client: client("B") });
  const first = manifest();
  const last = await runCotBackfillWorkflow({ ...b, client: client("B", true) });
  assert.equal(last.selectedTurns, 1);
  assert.partialDeepStrictEqual(last.stats, { dropped: 1 });
  assert.deepEqual(samples().map(m => m.at(-1).reasoning_content), ["B甲"]);
  assert.deepEqual(manifest().includedCotRunIds, [2]);
  assert.match(first.combo, /^[a-f0-9]{64}$/);
  assert.equal(manifest().combo, first.combo);
  assert.equal(manifest().cotRunId, "latest-combo");

  await runCotExportWorkflow({ ...options, outPath });
  assert.deepEqual(samples().map(m => m.at(-1).reasoning_content), ["B甲", "A乙"]);
  assert.equal(manifest().cotRunId, "latest-any");
});

test("原样复审后指定 CoT 批次仍可导出原对话，保留历史并遵守来源筛选", async t => {
  const { options, client, outPath, manifest, samples, calls, secret, sft } = await setup(t);
  await runCotBackfillWorkflow({ ...options, limit: 1, client: client("A") });
  await runCotBackfillWorkflow({ ...options, client: client("A") });
  await sft(true);
  const selected = { ...options, outPath, cotRunId: 2 };
  await runCotExportWorkflow(selected);
  assert.deepEqual(samples(), [[
    { role: "user", content: "甲" }, { role: "assistant", content: "甲答" },
    { role: "user", content: "乙" }, { role: "assistant", content: "乙答", reasoning_content: "A乙" },
  ]]);
  assert.deepEqual(manifest().includedSourceRunIds, [1]);
  await runCotExportWorkflow({ ...selected, dedup: "error" });
  assert.deepEqual(calls.map(c => c.roleId), ["cot.writer", "cot.judge", "cot.writer", "cot.judge"]);
  for (const req of calls) {
    assert.ok(!JSON.stringify([req.input, req.systemPrompt]).includes(secret));
    if (req.input.question === "乙") assert.deepEqual(req.input.history, samples()[0].slice(0, 2));
  }
  await runCotExportWorkflow({ ...selected, runIds: [2] });
  assert.deepEqual(samples(), []);
});

test("替换审核 Skill 后全淘汰清空文件，切回已完成组合零调用重导", async t => {
  const { options, client, calls, outPath, manifest, samples } = await setup(t);
  const judgeSkillPath = outPath + ".judge.md";
  writeFileSync(judgeSkillPath, "---\nstatus: ready\n---\n合成审核规则 B");
  const a = { ...options, exportOutPath: outPath, client: client("A") };
  const b = { ...a, judgeSkillPath, client: client("B") };
  await runCotBackfillWorkflow(a);
  const comboA = manifest().combo;
  const rejected = await runCotBackfillWorkflow({ ...b, client: client("B", true) });
  assert.partialDeepStrictEqual(rejected.stats, { dropped: 2 });
  assert.equal(calls.at(-1)?.input.skill, "合成审核规则 B");
  assert.deepEqual(samples(), []);
  assert.deepEqual(manifest().includedCotRunIds, []);
  const comboB = manifest().combo;
  assert.notEqual(comboA, comboB);
  const store = new CotStore(options.dbPath, { readOnly: true });
  try {
    assert.equal(comboA, JSON.parse(store.getCotRun(1)!.config_json).combo);
    assert.equal(comboB, JSON.parse(store.getCotRun(2)!.config_json).combo);
  } finally {
    store.close();
  }

  async function replay(config: typeof a, combo: string, label: string) {
    const before = calls.length;
    const result = await runCotBackfillWorkflow(config);
    assert.equal(result.selectedTurns, 0);
    assert.equal(calls.length, before);
    assert.equal(manifest().combo, combo);
    assert.deepEqual(samples().map(m => m.at(-1).reasoning_content), [label + "甲", label + "乙"]);
  }
  await replay(a, comboA, "A");
  await runCotBackfillWorkflow(b);
  await replay(a, comboA, "A");
  await replay(b, comboB, "B");
});

test("CoT zero-call re-export protects the SFT lock and SQLite sidecars", async t => {
  const { options, client, calls } = await setup(t);
  const config = { ...options, client: client("A") };
  await runCotBackfillWorkflow(config);
  const before = calls.length;
  const lock = options.dbPath + ".lock";
  const bytes = readFileSync(lock);
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    await assert.rejects(runCotBackfillWorkflow({ ...config, exportOutPath: lock + suffix }), /output_path_conflict/);
    await assert.rejects(runCotExportWorkflow({ ...options, reviewMdPath: lock + suffix }), /output_path_conflict/);
  }
  assert.equal(calls.length, before);
  assert.deepEqual(readFileSync(lock), bytes);
});
