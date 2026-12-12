import { storeConnection } from "./fixtures/store-connection.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runCli } from "../src/cli/index.js";
import { DataMakerStore } from "../src/sft/store/index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

async function workspace(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "data-maker-cli-"));
  t.after(async () => {
    const target = resolve(directory);
    assert.equal(target, directory);
    assert.ok(target.startsWith(join(tmpdir(), "data-maker-cli-")));
    await rm(target, { recursive: true, force: true });
  });
  return directory;
}

async function dm(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli/index.ts", ...args], {
    cwd: ROOT,
    env: { ...process.env, LLM_API_KEY: "test-project-key", LLM_MODEL: "fixture", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout += text; });
  child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
  const code = await new Promise<number | null>((resolveCode, reject) => {
    child.once("error", reject);
    child.once("close", resolveCode);
  });
  return { code, stdout, stderr };
}

test("unified CLI entrypoint prints help and reports unknown commands offline", async () => {
  const cleanEnv = { LLM_API_KEY: "", LLM_MODEL: "" };
  const help = await dm(["--help"], cleanEnv);
  assert.equal(help.code, 0, help.stderr);
  for (const token of ["sft", "cot", "eval", "status", "weimingzi", "textbook"]) {
    assert.ok(help.stdout.includes(token), token);
  }

  // Case-insensitive pipeline entrypoints
  const sftHelp = await dm(["SFT", "--help"], cleanEnv);
  assert.equal(sftHelp.code, 0, sftHelp.stderr);
  assert.match(sftHelp.stdout, /weimingzi/);
  assert.match(sftHelp.stdout, /textbook/);

  const failure = await dm(["unknown-group"], cleanEnv);
  assert.equal(failure.code, 1);
  assert.match(failure.stderr, /未知流程：unknown-group/);
  assert.equal(failure.stdout, "");
});

test("offline dm status inspects all stores read-only without creating missing SQLite files", async (t) => {
  const root = await workspace(t);
  const corpusDbPath = join(root, "weimingzi-corpus.sqlite");
  const dbPath = join(root, "weimingzi-sft-cot.sqlite");
  const cptDbPath = join(root, "weimingzi-cpt.sqlite");
  const evalDbPath = join(root, "weimingzi-eval.sqlite");
  const textbookDbPath = join(root, "textbook.sqlite");
  const cleanEnv = { LLM_API_KEY: "", LLM_MODEL: "" };

  const textRes = await dm(
    ["status", "--corpus-db", corpusDbPath, "--db", dbPath, "--cpt-db", cptDbPath, "--eval-db", evalDbPath, "--textbook-db", textbookDbPath],
    cleanEnv,
  );
  assert.equal(textRes.code, 0, textRes.stderr);
  assert.match(textRes.stdout, /pi-posttrain-loop 全局状态/);
  assert.match(textRes.stdout, /weimingzi-corpus\.sqlite/);
  assert.match(textRes.stdout, /weimingzi-sft-cot\.sqlite/);
  assert.match(textRes.stdout, /weimingzi-cpt\.sqlite/);
  assert.match(textRes.stdout, /weimingzi-eval\.sqlite/);
  assert.match(textRes.stdout, /npm run sft -- <weimingzi\|textbook>/);

  const jsonRes = await dm(
    ["status", "--json", "--corpus-db", corpusDbPath, "--db", dbPath, "--cpt-db", cptDbPath, "--eval-db", evalDbPath, "--textbook-db", textbookDbPath],
    cleanEnv,
  );
  assert.equal(jsonRes.code, 0, jsonRes.stderr);
  const parsed = JSON.parse(jsonRes.stdout) as {
    corpusDb: { exists: boolean };
    mainDb: { exists: boolean };
    cptDb: { exists: boolean };
    evalDb: { exists: boolean };
    textbookDb: { exists: boolean };
  };
  assert.equal(parsed.corpusDb.exists, false);
  assert.equal(parsed.mainDb.exists, false);
  assert.equal(parsed.cptDb.exists, false);
  assert.equal(parsed.evalDb.exists, false);
  assert.equal(parsed.textbookDb.exists, false);
  assert.deepEqual(await readdir(root), []);
});

test("unified CLI rejects invalid or legacy options before creating SQLite database", async (t) => {
  const root = await workspace(t);
  const db = ["--db", join(root, "should-not-exist.sqlite")];
  await assert.rejects(runCli(["synth", ...db]), /未知流程/);
  await assert.rejects(runCli(["stem", ...db]), /未知流程/);
  await assert.rejects(runCli(["textbook", ...db]), /未知流程/);
  await assert.rejects(runCli(["sft", "unknown-corpus", ...db]), /未知 sft 语料集/);
  await assert.rejects(runCli(["sft", "weimingzi", "suite", ...db]), /未知 sft weimingzi 动作/);
  await assert.rejects(runCli(["sft", "weimingzi", "all", ...db]), /未知 sft weimingzi 动作/);
  await assert.rejects(runCli(["sft", "weimingzi", "dpo", ...db]), /未知 sft weimingzi 动作/);
  await assert.rejects(runCli(["sft", "weimingzi", "questions", "--profile", "easy", ...db]), /--profile 仅支持/);
  await assert.rejects(runCli(["sft", "weimingzi", "dialogue", "--max-attempts", "0", ...db]), /--max-attempts/);
  for (const value of ["0", "501"]) {
    await assert.rejects(runCli(["sft", "weimingzi", "dialogue", "--concurrency", value, ...db]), /concurrency/);
  }
  await assert.rejects(runCli(["sft", "weimingzi", "dialogue", "--prompts", join(root, "missing"), ...db]), /missing/);
  await assert.rejects(runCli(["cot", "textbook", "status"]), /textbook 语料集的 CoT 制作流程尚未实现/);
  await assert.rejects(runCli(["eval", "textbook", "suites"]), /textbook 语料集的 Eval 评测流程尚未实现/);
  assert.deepEqual(await readdir(root), []);
});

test("live sft judge isolates role inputs, exports the revised answer and records training eligibility", async (t) => {
  const root = await workspace(t);
  const dbPath = join(root, "live.sqlite");
  const readySkillPath = join(root, "ready-judge.md");
  const placeholderSkillPath = join(root, "placeholder-judge.md");
  const style = join(root, "style.md");
  const styleBody = "STYLE 只设置表达方式。TODO：待填写风格。";
  const styleFile = `---\nstatus: placeholder\n---\n${styleBody}\n`;
  await writeFile(readySkillPath, "---\nstatus: ready\n---\n检查回答是否覆盖问题的要求。\n");
  await writeFile(placeholderSkillPath, "---\nstatus: placeholder\n---\nTODO 占位规则。\n");
  await writeFile(style, styleFile);

  const promptsDirectory = join(root, "prompts");
  await mkdir(promptsDirectory);
  const systemPrompts = { answer: "CUSTOM 回答 Agent", judge: "CUSTOM 质检 Agent" };
  for (const [role, text] of Object.entries(systemPrompts)) {
    await writeFile(join(promptsDirectory, `${role}.md`), text);
  }

  const question = "供电电压是多少？";
  const feedback = "补充明确的供电电压数值。";
  const seedStore = new DataMakerStore(dbPath);
  try {
    const material = seedStore.upsertMaterial({ videoId: "device", content: "供电电压12V。" });
    seedStore.insertQuestion({ materialId: material.id, question });
  } finally {
    seedStore.close();
  }

  const sentSystems: string[] = [];
  const sentInputs: Record<string, unknown>[] = [];
  const messageCounts: number[] = [];
  let calls = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      const step = calls++ % 4;
      const payload = JSON.parse(body) as { messages: { content: string | { type: string; text?: string }[] }[] };
      const textOf = (content: typeof payload.messages[number]["content"]) => typeof content === "string"
        ? content : content.map((part) => part.text ?? "").join("");
      sentSystems.push(textOf(payload.messages[0].content));
      sentInputs.push(JSON.parse(textOf(payload.messages[1].content)) as Record<string, unknown>);
      messageCounts.push(payload.messages.length);
      const text = step === 0 ? "请按要求供电。"
        : step === 1 ? JSON.stringify({ decision: "revise", issues: ["数值缺失"], feedback })
        : step === 2 ? "供电电压为12V。"
        : '{"decision":"pass","issues":[],"feedback":""}';
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected local TCP address");
  const env = { LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`, LLM_MAX_TOKENS: "256", LLM_CONTEXT_WINDOW: "32768", LLM_TIMEOUT_MS: "5000" };

  for (const ready of [false, true]) {
    const result = await dm([
      "sft", "weimingzi", "dialogue",
      "--db", dbPath,
      "--max-turns", "1",
      "--prompts", promptsDirectory,
      "--answer-style", style,
      "--quality-judge", ready ? readySkillPath : placeholderSkillPath,
      "--no-search",
    ], env);
    assert.equal(result.code, 0, result.stderr);

    const offset = ready ? 4 : 0;
    const sent = sentSystems.slice(offset, offset + 4);
    const judgeRule = ready ? "检查回答是否覆盖问题的要求。" : "TODO 占位规则。";
    // systemPrompt contains ONLY prompts/*.md (decoupled from skills)
    for (const prompt of [sent[0], sent[2]]) {
      assert.equal(prompt, "CUSTOM 回答 Agent");
      assert.ok(!prompt.includes(styleBody));
      assert.ok(!prompt.includes(judgeRule));
    }
    for (const prompt of [sent[1], sent[3]]) {
      assert.equal(prompt, "CUSTOM 质检 Agent");
      assert.ok(!prompt.includes(judgeRule));
      assert.ok(!prompt.includes(styleBody));
    }

    // Skill content is passed separately inside input.skill
    const inputs = sentInputs.slice(offset, offset + 4);
    assert.deepEqual(inputs, [
      { material: "供电电压12V。", question, skill: styleBody },
      { material: "供电电压12V。", question, answer: "请按要求供电。", skill: judgeRule },
      { material: "供电电压12V。", question, previousAnswer: "请按要求供电。", feedback, skill: styleBody },
      { material: "供电电压12V。", question, answer: "供电电压为12V。", skill: judgeRule },
    ]);

    if (ready) {
      const exportPath = join(root, "ready.jsonl");
      const exportRes = await dm([
        "sft", "weimingzi", "export",
        "--db", dbPath,
        "--out", exportPath,
      ], env);
      assert.equal(exportRes.code, 0, exportRes.stderr);
      const exportedLines = (await readFile(exportPath, "utf8")).trimEnd().split("\n");
      assert.equal(exportedLines.length, 1);
      const exportedSample = JSON.parse(exportedLines[0]!) as { tools?: unknown[]; messages: unknown[] };
      assert.ok(Array.isArray(exportedSample.tools) && exportedSample.tools.length >= 1);
      assert.deepEqual(exportedSample.messages, [
        { role: "user", content: question },
        { role: "assistant", content: "供电电压为12V。" },
      ]);
    }
  }

  const store = new DataMakerStore(dbPath, { readOnly: true });
  try {
    assert.equal(store.checkIntegrity().ok, true);
    const judgeRuns = storeConnection(store).prepare(
      "SELECT id, config_json, skills_json, export_policy_json FROM runs WHERE kind = 'answer_judge' ORDER BY id",
    ).all() as Array<{ id: number; config_json: string; skills_json: string; export_policy_json: string }>;
    assert.equal(judgeRuns.length, 2);

    assert.deepEqual(JSON.parse(judgeRuns[0]!.export_policy_json), { format: "messages_jsonl", training_enabled: false });
    assert.deepEqual(JSON.parse(judgeRuns[1]!.export_policy_json), { format: "messages_jsonl", training_enabled: true });

    for (const run of judgeRuns) {
      assert.equal(run.config_json.includes("test-project-key"), false);
      assert.equal(store.exportRunSamples(run.id).length, 1);
    }
  } finally {
    store.close();
  }

  assert.equal(calls, 8);
  assert.deepEqual(messageCounts, Array(8).fill(2), "each model call starts with only system and current user input");
});
