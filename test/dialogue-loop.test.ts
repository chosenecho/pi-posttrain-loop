import assert from "node:assert/strict";
import { test } from "node:test";
import type { PiClient, PiRequest } from "../src/engine/index.js";
import { runDialogueBatch } from "../src/sft/dialogue-loop.js";
import { DataMakerStore } from "../src/sft/store/index.js";

function makeClient(fn: (req: PiRequest) => Promise<string>): PiClient {
  return {
    async execute(req) {
      return { text: await fn(req), toolSteps: [], toolAttempts: [], durationMs: 0 };
    },
  };
}

test("runDialogueBatch supports multi-turn pass, early followup stop, Turn 2 exhaustion (0 results), and malformed error isolation", async (t) => {
  const store = new DataMakerStore(":memory:");
  t.after(() => store.close());

  const mat = store.upsertMaterial({ videoId: "BV-m/P001", content: "多轮材料原文" });
  const q1 = store.insertQuestion({ id: 1, materialId: mat.id, question: "问题一（两轮通过）" }).record;
  const q2 = store.insertQuestion({ id: 2, materialId: mat.id, question: "问题二（追问停止保留1轮）" }).record;
  const q3 = store.insertQuestion({ id: 3, materialId: mat.id, question: "问题三（第2轮耗尽作废）" }).record;
  const q4 = store.insertQuestion({ id: 4, materialId: mat.id, question: "问题四（追问畸形JSON报错）" }).record;

  let q1t2Attempt = 0;

  const client = makeClient(async (req) => {
    const question = String(req.input.question ?? "");
    if (req.roleId === "sft.answer") {
      if (question === q1.question) return "问题一首轮回答";
      if (question === "补充反例条件") {
        q1t2Attempt++;
        return q1t2Attempt === 1 ? "问题一第二轮初版" : "问题一第二轮修订最终版";
      }
      if (question === q2.question) return "问题二首轮回答";
      if (question === q3.question) return "问题三首轮回答";
      if (question === "第三题追问") return "问题三第二轮回答";
      if (question === q4.question) return "问题四首轮回答";
      throw new Error(`unexpected answer question: ${question}`);
    }
    if (req.roleId === "sft.judge") {
      if (question === "补充反例条件" && req.input.answer === "问题一第二轮初版") {
        return JSON.stringify({ decision: "revise", issues: ["不够充分"], feedback: "请正面回应反例" });
      }
      if (question === "第三题追问") {
        return JSON.stringify({ decision: "revise", issues: ["跑题"], feedback: "重新扣题" });
      }
      return JSON.stringify({ decision: "pass", issues: [], feedback: "" });
    }
    if (req.roleId === "sft.followup") {
      const history = req.input.history as Array<{ role: string; content: string }>;
      const firstQ = history[0]?.content;
      if (firstQ === q1.question) return JSON.stringify({ action: "followup", user: "补充反例条件" });
      if (firstQ === q2.question) return JSON.stringify({ action: "stop" });
      if (firstQ === q3.question) return JSON.stringify({ action: "followup", user: "第三题追问" });
      if (firstQ === q4.question) return "not valid json";
      throw new Error(`unexpected followup history: ${firstQ}`);
    }
    throw new Error(`unexpected roleId: ${req.roleId}`);
  });

  const summary = await runDialogueBatch({
    store,
    client,
    prompts: { answer: "回答提示词", judge: "质检提示词", followup: "追问提示词" },
    maxAttempts: 2,
    maxTurns: 2,
    config: { mode: "unit-test" },
  });

  assert.equal(summary.integrityOk, true);
  assert.equal(summary.questions, 4);
  assert.equal(summary.results, 2);
  assert.equal(summary.errors, 1);
  assert.deepEqual(summary.outcomes, { pass: 2, exhausted: 1, error: 1 });

  const samples = store.exportRunSamples(summary.runId);
  assert.equal(samples.every((sample) => Array.isArray(sample.tools) && sample.tools.length >= 1), true);
  assert.deepEqual(samples.map((sample) => sample.messages), [
    [
      { role: "user", content: "问题一（两轮通过）" },
      { role: "assistant", content: "问题一首轮回答" },
      { role: "user", content: "补充反例条件" },
      { role: "assistant", content: "问题一第二轮修订最终版" },
    ],
    [
      { role: "user", content: "问题二（追问停止保留1轮）" },
      { role: "assistant", content: "问题二首轮回答" },
    ],
  ]);
  const pureSamples = store.exportRunSamples(summary.runId, { alwaysDeclareSearch: false });
  assert.equal(pureSamples.every((sample) => sample.tools === undefined), true);
});

test("runDialogueBatch executes questions concurrently up to limit, isolates errors, and exports deterministically", async (t) => {
  const store = new DataMakerStore(":memory:");
  t.after(() => store.close());

  const mat = store.upsertMaterial({ videoId: "BV-conc/P001", content: "并发测试原文" });
  const ids = [1, 2, 3, 4, 5];
  for (const id of ids) {
    store.insertQuestion({ id, materialId: mat.id, question: `并发问题 ${id}` });
  }

  let inFlight = 0;
  let peakInFlight = 0;

  const client = makeClient(async (req) => {
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    try {
      const q = String(req.input.question ?? "");
      const num = Number(q.replace(/\D+/g, "")) || 1;
      const delayMs = req.roleId === "sft.answer" ? (6 - num) * 15 : 5;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (num === 3 && req.roleId === "sft.answer") {
        throw new Error("simulated q3 network failure");
      }
      if (req.roleId === "sft.answer") return `回答 ${num}`;
      return JSON.stringify({ decision: "pass", issues: [], feedback: "" });
    } finally {
      inFlight--;
    }
  });

  const summary = await runDialogueBatch({
    store,
    client,
    prompts: { answer: "回答", judge: "质检" },
    maxAttempts: 2,
    maxTurns: 1,
    concurrency: 3,
    config: { mode: "concurrency-test" },
  });

  assert.equal(peakInFlight, 3, "should genuinely execute 3 questions concurrently");
  assert.equal(summary.concurrency, 3);
  assert.equal(summary.integrityOk, true);
  assert.equal(summary.errors, 1);
  assert.equal(summary.results, 4);
  assert.deepEqual(summary.outcomes, { pass: 4, error: 1 });

  const exported = store.exportRunSamples(summary.runId);
  assert.deepEqual(exported.map((s) => s.messages[0].content), [
    "并发问题 1",
    "并发问题 2",
    "并发问题 4",
    "并发问题 5",
  ]);

  store.insertQuestion({ id: 6, materialId: mat.id, question: "新增问题 6" });
  const seenUnjudged: string[] = [];
  const retrySummary = await runDialogueBatch({
    store,
    client: makeClient(async (req) => {
      if (req.roleId === "sft.answer") {
        seenUnjudged.push(String(req.input.question));
        return "补跑回答";
      }
      return JSON.stringify({ decision: "pass", issues: [], feedback: "" });
    }),
    prompts: { answer: "回答", judge: "质检" },
    maxAttempts: 2,
    maxTurns: 1,
    onlyUnjudged: true,
    config: { mode: "unjudged-retry" },
  });
  assert.deepEqual(seenUnjudged.sort(), ["并发问题 3", "新增问题 6"]);
  assert.equal(retrySummary.questions, 2);
  assert.equal(retrySummary.results, 2);

  const seenTwoTurn: string[] = [];
  const twoTurnSummary = await runDialogueBatch({
    store,
    client: makeClient(async (req) => {
      if (req.roleId === "sft.answer" && req.input.history === undefined) {
        seenTwoTurn.push(String(req.input.question));
        return "首轮回答";
      }
      if (req.roleId === "sft.followup") return JSON.stringify({ action: "stop" });
      return JSON.stringify({ decision: "pass", issues: [], feedback: "" });
    }),
    prompts: { answer: "回答", judge: "质检", followup: "追问" },
    maxAttempts: 2,
    maxTurns: 2,
    onlyUnjudged: true,
    questionIds: [1, 2],
    config: { mode: "unjudged-2turn" },
  });
  assert.deepEqual(seenTwoTurn.sort(), ["并发问题 1", "并发问题 2"]);
  assert.equal(twoTurnSummary.results, 2);
});

test("runDialogueBatch retries transient empty/malformed model errors up to callMaxAttempts and drops only persistent failures", async (t) => {
  const store = new DataMakerStore(":memory:");
  t.after(() => store.close());

  const mat = store.upsertMaterial({ videoId: "BV-retry", content: "重试机制测试文稿" });
  store.insertQuestion({ id: 1, materialId: mat.id, question: "问题1：空正文重试后恢复" });
  store.insertQuestion({ id: 2, materialId: mat.id, question: "问题2：质检DSML串台重试后恢复" });
  store.insertQuestion({ id: 3, materialId: mat.id, question: "问题3：连续3次仍失败则丢弃" });

  const calls: Record<string, number> = {};

  const summary = await runDialogueBatch({
    store,
    client: makeClient(async (req) => {
      const q = String(req.input.question ?? "");
      const shortRole = req.roleId.replace(/^sft\./, "");
      const key = `${q}:${shortRole}`;
      calls[key] = (calls[key] ?? 0) + 1;
      const n = calls[key];

      if (q.startsWith("问题1")) {
        if (shortRole === "answer") {
          if (n === 1) throw new Error("模型返回空正文");
          return "问题1重试后恢复的回答";
        }
        return JSON.stringify({ decision: "pass", issues: [], feedback: "" });
      }
      if (q.startsWith("问题2")) {
        if (shortRole === "answer") return "问题2正常回答";
        if (shortRole === "judge") {
          if (n <= 2) return '{"decision":"revise","issues":["x"]</｜DSML｜ parameter>';
          return JSON.stringify({ decision: "pass", issues: [], feedback: "" });
        }
      }
      if (q.startsWith("问题3")) {
        if (shortRole === "answer") throw new Error("模型返回空正文");
      }
      throw new Error(`unexpected call ${key}`);
    }),
    prompts: { answer: "回答", judge: "质检" },
    maxAttempts: 2,
    maxTurns: 1,
    callMaxAttempts: 3,
    callRetryDelayMs: 0,
    config: { mode: "retry-test" },
  });

  assert.equal(summary.integrityOk, true);
  assert.equal(summary.results, 2);
  assert.equal(summary.errors, 1);
  assert.deepEqual(summary.outcomes, { pass: 2, error: 1 });

  assert.equal(calls["问题1：空正文重试后恢复:answer"], 2);
  assert.equal(calls["问题2：质检DSML串台重试后恢复:judge"], 3);
  assert.equal(calls["问题3：连续3次仍失败则丢弃:answer"], 3);

  const samples = store.exportRunSamples(summary.runId);
  assert.deepEqual(samples.map((s) => s.messages[0].content), [
    "问题1：空正文重试后恢复",
    "问题2：质检DSML串台重试后恢复",
  ]);
});
