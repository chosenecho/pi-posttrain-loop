import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { extractVideoKey, loadVideoChunks, queryProcessedVideoIndex, scanCorpusVideos } from "../src/synth/corpus.js";
import { runCorpusQuestionGeneration } from "../src/synth/corpus-questions.js";
import { DataMakerStore } from "../src/synth/store/index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "data-maker-corpus-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("batch-cli runs end-to-end video selection, question generation, 2-turn judge, export, and skips processed videos on repeat", async (t) => {
  const dir = await tempDir(t);
  const corpusDir = join(dir, "corpus");
  const dbPath = join(dir, "batch.sqlite");
  const exportPath = join(dir, "batch-train.jsonl");
  await mkdir(join(corpusDir, "by_bv", "BV_BATCH"), { recursive: true });
  await writeFile(join(corpusDir, "by_bv", "BV_BATCH", "P001.md"), "# 打包测试\n\n## P001\n上集核心观点");
  await writeFile(join(corpusDir, "by_bv", "BV_BATCH", "P002.md"), "# 打包测试\n\n## P002\n下集补充观点");

  let callCount = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      const payload = JSON.parse(body) as { tools?: Array<unknown>; messages: Array<{ content: string | Array<{ text?: string }> }> };
      callCount++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (payload.tools && payload.tools.length > 0) {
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

      const sysRaw = payload.messages[0].content;
      const sysText = typeof sysRaw === "string" ? sysRaw : sysRaw.map((p) => p.text ?? "").join("");
      const userRaw = payload.messages[1].content;
      const userText = typeof userRaw === "string" ? userRaw : userRaw.map((p) => p.text ?? "").join("");
      const userInput = JSON.parse(userText) as Record<string, unknown>;

      let text: string;
      if (sysText.includes("<judging-skill>")) {
        text = '{"decision":"pass","issues":[],"feedback":""}';
      } else if (sysText.includes("<followup-strategy>")) {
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

  const runBatch = async (args: string[]) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli/index.ts", "synth", "run", ...args], {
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

  // Run 1: generates question + runs 2-turn judge + exports 1 strict 2-turn JSONL line
  const first = await runBatch(["--input-dir", corpusDir, "--db", dbPath, "--limit", "5", "--max-turns", "2", "--export", exportPath]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(callCount, 6); // 1 question + 2 answer + 2 judge + 1 followup

  const { readFile } = await import("node:fs/promises");
  const lines = (await readFile(exportPath, "utf8")).trimEnd().split("\n");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), {
    messages: [
      { role: "user", content: "上下集核心观点是什么？" },
      { role: "assistant", content: "上集提出核心观点，下集展开补充。" },
      { role: "user", content: "下集和上集的衔接点在哪里？" },
      { role: "assistant", content: "下集补充了上集的边界条件。" },
    ],
  });

  // Run 2: all videos already processed -> 0 extra model calls!
  const second = await runBatch(["--input-dir", corpusDir, "--db", dbPath, "--limit", "5"]);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(callCount, 6);
  assert.match(second.stdout, /"selectedVideos": 0/);
});

test("loadVideoChunks keeps normal multi-P merged and splits oversized multi-P series along part boundaries", async (t) => {
  const dir = await tempDir(t);
  const videoDir = join(dir, "by_bv", "BV_LONG_SERIES");
  await mkdir(videoDir, { recursive: true });

  const p1 = "# 系列课\n\n## P001\n" + "甲".repeat(400);
  const p2 = "# 系列课\n\n## P002\n" + "乙".repeat(400);
  const p3 = "# 系列课\n\n## P003\n" + "丙".repeat(900);
  await writeFile(join(videoDir, "P001.md"), p1);
  await writeFile(join(videoDir, "P002.md"), p2);
  await writeFile(join(videoDir, "P003.md"), p3);

  const [unit] = await scanCorpusVideos(dir);
  assert.equal(unit.videoId, "BV_LONG_SERIES");

  // Default maxChunkChars (32,000) keeps all 3 parts merged as 1 unit
  const singleChunk = await loadVideoChunks(unit);
  assert.equal(singleChunk.length, 1);
  assert.equal(singleChunk[0].videoId, "BV_LONG_SERIES");
  assert.equal(singleChunk[0].partCount, 3);

  // With maxChunkChars = 1000, P001+P002 (~830 chars) merge into P001-P002, and P003 (~920 chars) becomes P003
  const splitChunks = await loadVideoChunks(unit, { maxChunkChars: 1000 });
  assert.equal(splitChunks.length, 2);
  assert.equal(splitChunks[0].videoId, "BV_LONG_SERIES/P001-P002");
  assert.equal(splitChunks[0].partCount, 2);
  assert.equal(splitChunks[1].videoId, "BV_LONG_SERIES/P003");
  assert.equal(splitChunks[1].partCount, 1);

  // extractVideoKey normalizes both range and single-part chunk IDs back to BV_LONG_SERIES
  assert.equal(extractVideoKey(splitChunks[0].videoId), "BV_LONG_SERIES");
  assert.equal(extractVideoKey(splitChunks[1].videoId), "BV_LONG_SERIES");
});

test("per-profile dedup allows running the same video across short, medium, long, xlong, trap independently", async (t) => {
  const dir = await tempDir(t);
  const videoDir = join(dir, "by_bv", "BV_MULTI_PROFILE");
  await mkdir(videoDir, { recursive: true });
  await writeFile(join(videoDir, "P001.md"), "这是一段用于测试多套 Skill 独立去重的视频正文。".repeat(40));

  const units = await scanCorpusVideos(dir);
  assert.equal(units.length, 1);

  const store = new DataMakerStore(join(dir, "multi-profile.sqlite"));
  try {
    const observedMaxQuestions: Record<string, number> = {};
    const makeRunner = (profile: string, questionText: string) =>
      (tools: Array<{ execute: (id: string, input: unknown) => Promise<unknown> }>) =>
        async (req: { input: Record<string, unknown> }) => {
          observedMaxQuestions[profile] = Number(req.input.max_questions);
          await tools[0]!.execute("call-1", {
            video_id: req.input.video_id,
            questions: [questionText],
          });
          return "saved";
        };

    const shortRes = await runCorpusQuestionGeneration({
      store,
      config: { baseUrl: "http://127.0.0.1/v1", apiKey: "k", modelId: "fixture", maxTokens: 256, contextWindow: 8192, timeoutMs: 5000 },
      systemPrompt: "short-q",
      skills: [],
      candidates: units,
      concurrency: 1,
      split: "train",
      profile: "short",
      createRunner: makeRunner("short", "这事靠谱吗？"),
    });
    assert.equal(shortRes.processedVideos, 1);
    assert.equal(shortRes.savedQuestions, 1);
    assert.equal(observedMaxQuestions.short, 8);

    // Same video is marked processed for "short" but NOT for "medium"
    assert.equal(queryProcessedVideoIndex(store, "short").processedVideoKeys.has("BV_MULTI_PROFILE"), true);
    assert.equal(queryProcessedVideoIndex(store, "medium").processedVideoKeys.has("BV_MULTI_PROFILE"), false);

    // Running "medium" on the exact same video must NOT be skipped by sha256 or video_key
    const mediumRes = await runCorpusQuestionGeneration({
      store,
      config: { baseUrl: "http://127.0.0.1/v1", apiKey: "k", modelId: "fixture", maxTokens: 256, contextWindow: 8192, timeoutMs: 5000 },
      systemPrompt: "medium-q",
      skills: [],
      candidates: units,
      concurrency: 1,
      split: "train",
      profile: "medium",
      createRunner: makeRunner("medium", "这种现象背后的运作机制到底是什么？"),
    });
    assert.equal(mediumRes.processedVideos, 1);
    assert.equal(mediumRes.skippedBySha256, 0);
    assert.equal(mediumRes.savedQuestions, 1);
    assert.equal(observedMaxQuestions.medium, 8);
    assert.equal(queryProcessedVideoIndex(store, "medium").processedVideoKeys.has("BV_MULTI_PROFILE"), true);

    // Re-running "short" without --force skips by sha256 under the same profile
    const shortAgain = await runCorpusQuestionGeneration({
      store,
      config: { baseUrl: "http://127.0.0.1/v1", apiKey: "k", modelId: "fixture", maxTokens: 256, contextWindow: 8192, timeoutMs: 5000 },
      systemPrompt: "short-q",
      skills: [],
      candidates: units,
      concurrency: 1,
      split: "train",
      profile: "short",
      createRunner: makeRunner("short-2", "不应被执行"),
    });
    assert.equal(shortAgain.processedVideos, 0);
    assert.equal(shortAgain.skippedBySha256, 1);
  } finally {
    store.close();
  }
});
