import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { queryProcessedVideoIndex, runQuestionGeneration } from "../src/sft/question-gen.js";
import { DataMakerStore } from "../src/sft/store/index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "data-maker-sft-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("atomic SFT CLI runs questions -> dialogue -> export over pre-ingested DB materials with decoupled skill input", async (t) => {
  const dir = await tempDir(t);
  const dbPath = join(dir, "batch.sqlite");
  const exportPath = join(dir, "batch-train.jsonl");

  const seed = new DataMakerStore(dbPath);
  try {
    seed.upsertMaterial({
      videoId: "BV_BATCH",
      content: "# 打包测试\n\n## P001\n上集核心观点\n\n## P002\n下集补充观点",
    });
  } finally {
    seed.close();
  }

  let callCount = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      const payload = JSON.parse(body) as {
        tools?: Array<{ function?: { name?: string } }>;
        messages: Array<{ content: string | Array<{ text?: string }> }>;
      };
      callCount++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const sysRaw = payload.messages[0]!.content;
      const sysText = typeof sysRaw === "string" ? sysRaw : sysRaw.map((p) => p.text ?? "").join("");
      const userRaw = payload.messages[1]!.content;
      const userText = typeof userRaw === "string" ? userRaw : userRaw.map((p) => p.text ?? "").join("");
      const userInput = JSON.parse(userText) as Record<string, unknown>;

      // Verify systemPrompt stays pure prompts/*.md while skill is injected separately into input.skill
      assert.doesNotMatch(sysText, /<(question-design|answer-style|judging-skill|followup-strategy)>/);
      assert.equal(typeof userInput.skill, "string");
      assert.ok((userInput.skill as string).trim().length > 0);

      if (payload.tools?.some((tool) => tool.function?.name === "save_questions")) {
        const args = JSON.stringify({ video_id: "BV_BATCH", questions: ["上下集核心观点是什么？"] });
        res.write(`data: ${JSON.stringify({
          id: "q", object: "chat.completion.chunk", created: 1, model: "fixture",
          choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "tc_1", type: "function", function: { name: "save_questions", arguments: args } }] }, finish_reason: null }],
        })}\n\n`);
        res.write(`data: ${JSON.stringify({
          id: "q", object: "chat.completion.chunk", created: 1, model: "fixture",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }

      let text: string;
      if (sysText.includes("# 质检 Agent")) {
        text = '{"decision":"pass","issues":[],"feedback":""}';
      } else if (sysText.includes("# 多轮追问 Agent")) {
        text = '{"action":"followup","user":"下集和上集的衔接点在哪里？"}';
      } else {
        text = userInput.history ? "下集补充了上集的边界条件。" : "上集提出核心观点，下集展开补充。";
      }
      res.write(`data: ${JSON.stringify({
        id: `b${callCount}`, object: "chat.completion.chunk", created: 1, model: "fixture",
        choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: `b${callCount}`, object: "chat.completion.chunk", created: 1, model: "fixture",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("expected TCP address");

  const env = {
    LLM_BASE_URL: `http://127.0.0.1:${addr.port}/v1`,
    LLM_MAX_TOKENS: "256",
    LLM_CONTEXT_WINDOW: "32768",
    LLM_TIMEOUT_MS: "5000",
  };

  const runSft = async (action: string, args: string[]) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli/index.ts", "sft", "weimingzi", action, ...args], {
      cwd: ROOT,
      env: { ...process.env, LLM_API_KEY: "fixture-key", LLM_MODEL: "fixture", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    return { code, stdout, stderr };
  };

  // Stage 1: questions
  const q1 = await runSft("questions", ["--db", dbPath, "--profile", "medium", "--limit", "5"]);
  assert.equal(q1.code, 0, q1.stderr);
  assert.equal(callCount, 1);

  // Stage 2: dialogue (2 turns)
  const d1 = await runSft("dialogue", ["--db", dbPath, "--profile", "medium", "--max-turns", "2", "--no-search"]);
  assert.equal(d1.code, 0, d1.stderr);
  assert.equal(callCount, 6); // 1 question + 2 answer + 2 judge + 1 followup

  // Stage 3: export
  const e1 = await runSft("export", ["--db", dbPath, "--out", exportPath]);
  assert.equal(e1.code, 0, e1.stderr);

  const lines = (await readFile(exportPath, "utf8")).trimEnd().split("\n");
  assert.equal(lines.length, 1);
  const exportedSample = JSON.parse(lines[0]!) as { tools?: unknown[]; messages: unknown[] };
  assert.ok(Array.isArray(exportedSample.tools) && exportedSample.tools.length >= 1);
  assert.deepEqual(exportedSample.messages, [
    { role: "user", content: "上下集核心观点是什么？" },
    { role: "assistant", content: "上集提出核心观点，下集展开补充。" },
    { role: "user", content: "下集和上集的衔接点在哪里？" },
    { role: "assistant", content: "下集补充了上集的边界条件。" },
  ]);

  // Re-running Stage 1 skips already-processed materials -> 0 extra calls
  const q2 = await runSft("questions", ["--db", dbPath, "--profile", "medium", "--limit", "5"]);
  assert.equal(q2.code, 0, q2.stderr);
  assert.equal(callCount, 6);
  assert.match(q2.stdout, /"selectedMaterials": 0/);
});

test("per-profile dedup runs independently and injects skill via input without mutating systemPrompt", async (t) => {
  const dir = await tempDir(t);
  const store = new DataMakerStore(join(dir, "multi-profile.sqlite"));
  try {
    const materials = [{
      videoId: "BV_MULTI_PROFILE",
      content: "这是一段用于测试多套 Skill 独立去重的视频正文。".repeat(40),
    }];
    const observed: Array<{ profile: string; systemPrompt: string; skill: unknown; maxQuestions: number }> = [];
    const makeClient = (profile: string, questionText: string) => ({
      async execute(req: { systemPrompt: string; input: Record<string, unknown>; tools?: unknown }) {
        observed.push({
          profile,
          systemPrompt: req.systemPrompt,
          skill: req.input.skill,
          maxQuestions: Number(req.input.max_questions),
        });
        const tools = (Array.isArray(req.tools) ? req.tools : []) as Array<{ execute: (id: string, input: unknown) => Promise<unknown> }>;
        await tools[0]!.execute("call-1", {
          video_id: req.input.video_id,
          questions: [questionText],
        });
        return { text: "saved", toolSteps: [], toolAttempts: [], durationMs: 0 };
      },
    });
    const fixtureConfig = {
      endpoint: { baseUrl: "http://127.0.0.1/v1", apiKey: "k", modelId: "fixture", contextWindow: 8192 },
      maxTokens: 256,
      timeoutMs: 5000,
      thinkingLevel: "high" as const,
    };

    const shortRes = await runQuestionGeneration({
      store,
      config: fixtureConfig,
      systemPrompt: "PURE_SYSTEM_PROMPT",
      skill: { name: "question-design", status: "ready", body: "SHORT_SKILL_BODY", sha256: "a" },
      materials,
      concurrency: 1,
      profile: "short",
      client: makeClient("short", "这事靠谱吗？"),
    });
    assert.equal(shortRes.processedMaterials, 1);
    assert.equal(shortRes.savedQuestions, 1);
    assert.equal(observed[0]!.systemPrompt, "PURE_SYSTEM_PROMPT");
    assert.equal(observed[0]!.skill, "SHORT_SKILL_BODY");
    assert.equal(observed[0]!.maxQuestions, 8);

    assert.equal(queryProcessedVideoIndex(store, "short").processedVideoKeys.has("BV_MULTI_PROFILE"), true);
    assert.equal(queryProcessedVideoIndex(store, "medium").processedVideoKeys.has("BV_MULTI_PROFILE"), false);

    const mediumRes = await runQuestionGeneration({
      store,
      config: fixtureConfig,
      systemPrompt: "PURE_SYSTEM_PROMPT",
      skill: { name: "question-design", status: "ready", body: "MEDIUM_SKILL_BODY", sha256: "b" },
      materials,
      concurrency: 1,
      profile: "medium",
      client: makeClient("medium", "这种现象背后的运作机制到底是什么？"),
    });
    assert.equal(mediumRes.processedMaterials, 1);
    assert.equal(mediumRes.skippedBySha256, 0);
    assert.equal(mediumRes.savedQuestions, 1);
    assert.equal(observed[1]!.skill, "MEDIUM_SKILL_BODY");
    assert.equal(queryProcessedVideoIndex(store, "medium").processedVideoKeys.has("BV_MULTI_PROFILE"), true);

    const shortAgain = await runQuestionGeneration({
      store,
      config: fixtureConfig,
      systemPrompt: "PURE_SYSTEM_PROMPT",
      materials,
      concurrency: 1,
      profile: "short",
      client: makeClient("short-2", "不应被执行"),
    });
    assert.equal(shortAgain.processedMaterials, 0);
    assert.equal(shortAgain.skippedBySha256, 1);
  } finally {
    store.close();
  }
});
