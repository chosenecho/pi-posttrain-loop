import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  assembleRole,
  createExecutionResolver,
  createLoopSession,
  createPiRuntime,
  parseRoleThinkingLevels,
  runMultiTurnLoop,
  runReviseLoop,
  type CheckpointAdapter,
  type CheckpointRecord,
  type ExecutionProfile,
  type PiRuntime,
  type RoleSpec,
} from "../src/engine/index.js";

async function localApi(
  t: TestContext,
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected TCP server address");
  return `http://127.0.0.1:${address.port}/v1`;
}

function fakeProfile(overrides: Partial<ExecutionProfile> = {}): ExecutionProfile {
  return {
    endpoint: {
      baseUrl: "http://127.0.0.1:9999/v1",
      modelId: "fake-model",
      apiKey: "fake-key",
      contextWindow: 32768,
      minIntervalMs: 0,
    },
    thinkingLevel: "medium",
    maxTokens: 256,
    timeoutMs: 5000,
    ...overrides,
  };
}

test("PiRuntime streams Chat Completions and passes through native reasoningText", async (t) => {
  const receivedBodies: Array<Record<string, unknown>> = [];
  const baseUrl = await localApi(t, (request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      receivedBodies.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({
        id: "cmpl-1",
        object: "chat.completion.chunk",
        created: 1,
        model: "local-reasoner",
        choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "先分析已知条件，再给出结论。" }, finish_reason: null }],
      })}\n\n`);
      response.write(`data: ${JSON.stringify({
        id: "cmpl-1",
        object: "chat.completion.chunk",
        created: 1,
        model: "local-reasoner",
        choices: [{ index: 0, delta: { content: "{\"ok\":true}" }, finish_reason: null }],
      })}\n\n`);
      response.write(`data: ${JSON.stringify({
        id: "cmpl-1",
        object: "chat.completion.chunk",
        created: 1,
        model: "local-reasoner",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });

  const runtime = createPiRuntime();
  const result = await runtime.execute({
    systemPrompt: "你是严谨的推理助手",
    input: { question: "2+2=?" },
    profile: {
      endpoint: { baseUrl, modelId: "local-reasoner", apiKey: "k", contextWindow: 32768, minIntervalMs: 0 },
      thinkingLevel: "high",
      maxTokens: 128,
      timeoutMs: 5000,
    },
  });

  assert.equal(result.text, "{\"ok\":true}");
  assert.equal(result.reasoningText, "先分析已知条件，再给出结论。");
  assert.equal(result.toolSteps.length, 0);
  assert.equal(receivedBodies.length, 1);
  assert.equal(receivedBodies[0]?.reasoning_effort, "high");
});

test("RoleAssembler enforces train-only / eval-only skill isolation and captures SHA-256 snapshots", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-engine-role-test-"));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const trainSkillDir = join(root, "skills", "answer-style");
  const evalSkillDir = join(root, "skills", "eval", "probe-writer");
  const forbiddenTrainDir = join(root, "skills", "quality-judge");
  await mkdir(trainSkillDir, { recursive: true });
  await mkdir(evalSkillDir, { recursive: true });
  await mkdir(forbiddenTrainDir, { recursive: true });

  const trainSkillPath = join(trainSkillDir, "SKILL.md");
  const evalSkillPath = join(evalSkillDir, "SKILL.md");
  const forbiddenTrainPath = join(forbiddenTrainDir, "SKILL.md");
  await writeFile(trainSkillPath, "---\nstatus: ready\n---\n保持清晰简洁。\n", "utf8");
  await writeFile(evalSkillPath, "---\nstatus: ready\n---\n构造对抗探针。\n", "utf8");
  await writeFile(forbiddenTrainPath, "---\nstatus: ready\n---\n训练裁判规则。\n", "utf8");

  const trainRole: RoleSpec<{ q: string }, string> = {
    id: "synth.answer",
    prompt: { kind: "inline", text: "基础回答提示词", label: "synth.answer" },
    skillSlots: [{ name: "answer-style", xmlTag: "answer-style", required: true, policy: "train-only" }],
    buildInput: (ctx) => ({ question: ctx.q }),
    parseOutput: (raw) => raw.trim(),
  };

  const compiled = await assembleRole(trainRole, {
    skills: [{ slot: "answer-style", path: trainSkillPath }],
  });
  assert.match(compiled.systemPrompt, /基础回答提示词/);
  assert.match(compiled.systemPrompt, /<answer-style>\n保持清晰简洁。\n<\/answer-style>/);
  assert.equal(compiled.skillSnapshots.length, 1);
  assert.equal(compiled.skillSnapshots[0]?.name, "answer-style");
  assert.equal(compiled.promptSha256.length, 64);

  await assert.rejects(
    () => assembleRole(trainRole, { skills: [{ slot: "answer-style", path: evalSkillPath }] }),
    /禁止加载测试集专用 Skill/,
  );

  const evalRole: RoleSpec<{ q: string }, string> = {
    id: "eval.probe_writer",
    prompt: { kind: "inline", text: "出题提示词", label: "eval.probe_writer" },
    skillSlots: [{ name: "probe-writer", xmlTag: "probe-writer", required: true, policy: "eval-only" }],
    buildInput: (ctx) => ({ question: ctx.q }),
    parseOutput: (raw) => raw.trim(),
  };

  await assert.rejects(
    () => assembleRole(evalRole, { skills: [{ slot: "probe-writer", path: forbiddenTrainPath }] }),
    /评测 Skill 隔离拦截/,
  );
});

test("LoopSession enforces dynamic thinkingLevel, retries malformed output, and replays checkpoints", async () => {
  const observedThinking: string[] = [];
  let runtimeCalls = 0;
  const fakeRuntime: PiRuntime = {
    async execute(req) {
      runtimeCalls++;
      observedThinking.push(req.profile.thinkingLevel);
      if (runtimeCalls === 1) {
        return { text: "not-json", toolSteps: [], toolAttempts: [], durationMs: 1 };
      }
      return {
        text: JSON.stringify({ answer: "已通过" }),
        reasoningText: "模型内部推理",
        toolSteps: [],
        toolAttempts: [],
        durationMs: 2,
      };
    },
  };

  const role = await assembleRole({
    id: "custom.solver",
    prompt: { kind: "inline", text: "solver", label: "solver" },
    buildInput: (ctx: { prompt: string }) => ({ prompt: ctx.prompt }),
    parseOutput: (raw) => {
      const parsed = JSON.parse(raw) as { answer?: string };
      if (!parsed.answer) throw new Error("missing answer");
      return parsed.answer;
    },
  });

  const saved = new Map<string, CheckpointRecord>();
  const invalidLog: string[] = [];
  const checkpoint: CheckpointAdapter = {
    get: (key) => saved.get(key),
    save: (key, rec) => {
      saved.set(key, rec);
    },
    recordInvalid: (key, rec) => {
      invalidLog.push(`${key}:${rec.roleId}`);
    },
  };

  const roleLevels = parseRoleThinkingLevels("custom.solver=max,other.role=low");
  const policy = {
    callRetry: { maxAttempts: 2, delayMs: 0 },
    resolveExecution: createExecutionResolver({
      defaultProfile: fakeProfile({ thinkingLevel: "low" }),
      roleThinkingLevels: roleLevels,
    }),
  };

  const session1 = createLoopSession({ taskId: "task-1", runtime: fakeRuntime, policy, checkpoint });
  const first = await session1.invoke(role, { prompt: "hello" }, { stage: "solve", turnNo: 1, attemptNo: 1 });
  assert.equal(first.parsed, "已通过");
  assert.equal(first.reasoningText, "模型内部推理");
  assert.equal(first.replayed, false);
  assert.equal(runtimeCalls, 2);
  assert.deepEqual(observedThinking, ["max", "max"]);
  assert.equal(invalidLog.length, 1);

  // Second session replays directly from checkpoint without calling runtime.
  const session2 = createLoopSession({ taskId: "task-1", runtime: fakeRuntime, policy, checkpoint });
  const replayed = await session2.invoke(role, { prompt: "hello" }, { stage: "solve", turnNo: 1, attemptNo: 1 });
  assert.equal(replayed.parsed, "已通过");
  assert.equal(replayed.reasoningText, "模型内部推理");
  assert.equal(replayed.replayed, true);
  assert.equal(runtimeCalls, 2);
});

test("runReviseLoop short-circuits LLM judge on host verifier failure and routes repair target", async () => {
  let judgeCalls = 0;
  const seenRepairs: Array<string | undefined> = [];

  const result = await runReviseLoop<string, { score: number }, "calculation" | "prose">({
    maxAttempts: 3,
    produce: async ({ attemptNo, repair }) => {
      seenRepairs.push(repair);
      if (attemptNo === 1) return "bad-math";
      if (attemptNo === 2) return "good-math-rough-prose";
      return "good-math-clean-prose";
    },
    hostVerify: ({ artifact }) => {
      if (artifact === "bad-math") {
        return { decision: "revise", feedback: "ledger mismatch", repair: "calculation" };
      }
      return { decision: "pass" };
    },
    judge: async ({ artifact }) => {
      judgeCalls++;
      if (artifact === "good-math-rough-prose") {
        return { decision: "revise", feedback: "polish wording", repair: "prose", review: { score: 60 } };
      }
      return { decision: "pass", review: { score: 95 } };
    },
  });

  assert.equal(result.status, "pass");
  assert.equal(result.artifact, "good-math-clean-prose");
  assert.equal(result.attempts.length, 3);
  assert.equal(result.attempts[0]?.hostRejected, true);
  assert.equal(judgeCalls, 2);
  assert.deepEqual(seenRepairs, [undefined, "calculation", "prose"]);
});

test("runMultiTurnLoop progresses turns and stops cleanly on decider stop", async () => {
  const result = await runMultiTurnLoop<string, { turnNo: number; text: string }>({
    maxTurns: 4,
    initialInput: "Q1",
    runTurn: async ({ turnNo, input }) => ({
      status: "pass",
      result: { turnNo, text: `A:${input}` },
    }),
    decideNext: async ({ turnNo }) => {
      if (turnNo === 2) return { action: "stop", reason: "resolved" };
      return { action: "continue", nextInput: `Q${turnNo + 1}` };
    },
  });

  assert.equal(result.status, "completed");
  assert.equal(result.stopReason, "decider_stop");
  assert.equal(result.turns.length, 2);
  assert.deepEqual(result.turns.map((t) => t.text), ["A:Q1", "A:Q2"]);
});
