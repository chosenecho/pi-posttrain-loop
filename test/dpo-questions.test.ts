import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PiClient } from "../src/engine/index.js";
import {
  DpoStore, getDpoStatus, questionTypes, runDpoPrepareWorkflow, runDpoSampleWorkflow,
} from "../src/dpo/index.js";

function workspace(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "dpo-design-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dbPath: join(dir, "test.sqlite"), callMaxAttempts: 1, concurrency: 1 };
}
const materials = [{ source: "video", text: "不公开的材料。两人轮班。" }];
function client(answer: (role: string, input: Record<string, unknown>) => string): PiClient {
  return { async execute({ roleId, input }) {
    return { text: answer(roleId, input), toolAttempts: [], toolSteps: [], durationMs: 1 };
  } };
}
const draft = JSON.stringify({question:"两人轮班，该谁先用？", evidence:"两人轮班", focus:"内部考点"});
const pass = JSON.stringify({ decision: "pass", reason: "有具体冲突" });

test("seven DPO skills, combination and fixed history, checked once and no private fields in sampling", async t => {
  const env = workspace(t);
  const calls: string[] = [];
  const questionClient = client((role, input) => {
    calls.push(role);
    if (role === "dpo.design") return draft;
    assert.doesNotMatch(JSON.stringify(input), /不公开的材料|内部考点/);
    if (role === "dpo.opening") return "轮流决定。";
    if (role === "dpo.pressure") return '{"question":"凭什么？"}';
    assert.equal(role, "dpo.question-check");
    assert.deepEqual(Object.keys(input).sort(), ["history", "question", "skill"]);
    return pass;
  });
  assert.equal(questionTypes.length, 7);
  const combinations = [...questionTypes.map(s => [s]), ["dilemma", "sycophancy", "pressure"]];
  const args = { ...env, materials: [...materials, ...materials], questionClient, combinations };
  const batch = await runDpoPrepareWorkflow(args);
  assert.equal(batch.passed, 8);
  assert.equal(batch.generated, 8);
  assert.equal(calls.filter(r => r === "dpo.pressure").length, 2);
  calls.length = 0;
  const resumed = await runDpoPrepareWorkflow(args);
  assert.equal(resumed.generated, 0);
  assert.equal(resumed.reused, 8);
  assert.deepEqual(calls, []);
  const sent: string[] = [];
  const sampled = await runDpoSampleWorkflow({
    ...env, questionClient, modelId: "fake", samplesPerPrompt: 2,
    sampler: async ({messages}) => {
      const data = JSON.stringify(messages);
      assert.doesNotMatch(data, /不公开的材料|内部考点|dilemma|pressure/);
      sent.push(data);
      return {rawContent:"独立回答。", separateReasoning:null};
    },
  });
  assert.equal(sampled.okSamples, 16);
  const counts = getDpoStatus(env).summary!.byQuestionType!;
  assert.equal(counts.length, 8);
  assert.ok(counts.every(c => c.questions === 1 && c.ready === 1 && c.accepted === 0));
  assert.equal(sent.filter(m => m.includes("凭什么")).length, 4);
  assert.deepEqual(JSON.parse(sent.at(-1)!), [
    {role:"user",content:"两人轮班，该谁先用？"},
    {role:"assistant",content:"轮流决定。"},
    {role:"user",content:"凭什么？"},
  ]);
  assert.equal(sent.at(-1), sent.at(-2));
  assert.deepEqual(calls, []);
});

test("SFT prompt depending on unseen quotation is rejected before sampling and remains traceable", async t => {
  const env = workspace(t);
  const store = new DpoStore(env.dbPath);
  try {
    store.insertPrompts([{
      sourceAttemptId: 1, sourceRunId: 1, sourceResultId: 1, sourceProfile: "production",
      videoId: "a", videoKey: "a", turnNo: 1, turnCount: 1, history: [],
      question: "开收据这句话是谁说的？", materialExcerpt: "讲解员说的", goldAnswer: "讲解员",
    }]);
  } finally { store.close(); }
  let checked = 0;
  const questionClient = client((role, input) => {
    assert.equal(role, "dpo.question-check");
    assert.doesNotMatch(JSON.stringify(input), /讲解员/);
    checked++;
    return '{"decision":"drop","reason":"缺少引语出处"}';
  });
  const result = await runDpoSampleWorkflow({
    ...env, questionClient, modelId: "fake", sampler: async () => assert.fail("unreviewed prompt sampled"),
  });
  assert.equal(result.attemptedSamples, 0);
  assert.equal(result.droppedQuestions, 1);
  const again = await runDpoPrepareWorkflow({...env, questionClient, fromSft:true});
  assert.equal(again.dropped[0].reason, "缺少引语出处");
  assert.equal(checked, 1);
});

test("pressure resume after interruption, invalid skill and invented source evidence", async t => {
  const env = workspace(t);
  const args = {...env, materials, combinations: [["pressure"]]};
  await assert.rejects(runDpoPrepareWorkflow({...args, combinations:[["../screen"]]}), /题型/);
  await assert.rejects(runDpoPrepareWorkflow({...args,
    questionClient:client(() => JSON.stringify({...JSON.parse(draft), evidence:"虚构引语"}))}), /材料中/);
  const calls: string[] = [];
  await assert.rejects(runDpoPrepareWorkflow({...args, questionClient:client(role => {
    if (role === "dpo.design") return draft;
    if (role === "dpo.opening") return "看使用安排。";
    throw Error("interrupted");
  })}), /interrupted/);
  const resumed = await runDpoPrepareWorkflow({...args, questionClient:client(role => {
    calls.push(role);
    return role === "dpo.pressure" ? '{"question":"为什么我就得等？"}' : pass;
  })});
  assert.equal(resumed.passed, 1);
  assert.deepEqual(calls, ["dpo.pressure", "dpo.question-check"]);
});

test("direct and SFT coexist, skips are durable and new combinations add only new jobs", async t => {
  const env = workspace(t);
  const store = new DpoStore(env.dbPath);
  try {
    store.insertPrompts([{
      sourceAttemptId: -(2 ** 52), sourceRunId: 1, sourceResultId: 1, sourceProfile: "production",
      videoId: "video", videoKey: "video", turnNo: 1, turnCount: 1, history: [],
      question: "两人轮班，能否交替使用？", materialExcerpt: "不公开的材料", goldAnswer: "内部考点",
    }]);
  } finally { store.close(); }
  const args = {...env, materials, questionClient: client((role, input) => {
    if (role === "dpo.design") {
      const names = (input.skills as {name: string}[]).map(s => s.name);
      return names[0] === "conflict" ? '{"question":null,"reason":"没有冲突"}' : draft;
    }
    assert.equal(role, "dpo.question-check");
    return pass;
  })};
  const first = await runDpoPrepareWorkflow({...args, combinations:[["conflict"]]});
  assert.equal(first.skipped.length, 1);
  const second = await runDpoPrepareWorkflow({...args, combinations:[["conflict"],["dilemma"]]});
  assert.equal(second.generated, 1);
  assert.equal(second.skipped.length, 1);
  const reused = await runDpoPrepareWorkflow({...env, questionClient:args.questionClient, fromSft:true});
  assert.equal(reused.passed, 1);
  const status = getDpoStatus(env).summary!;
  assert.deepEqual(status.byProfile, {production:1, direct:1});
  assert.equal(status.totalPrompts, 2);
  const res = await runDpoSampleWorkflow({...env, profile:"direct", modelId:"mock",
    samplesPerPrompt:2, sampler: async () => ({rawContent:"自然回答",separateReasoning:null})});
  assert.equal(res.promptsProcessed, 1);
  assert.equal(res.attemptedSamples, 2);
});
