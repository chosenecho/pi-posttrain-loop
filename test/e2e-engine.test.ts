import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { EvalStore } from "../src/eval/store/index.js";
import { TextbookStore } from "../src/textbook/store.js";
import { DataMakerStore } from "../src/sft/store/index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

interface CapturedChatRequest {
  url: string;
  model: string;
  reasoningEffort?: string;
  systemPrompt: string;
  userRaw: string;
  userJson?: Record<string, unknown>;
  toolNames: string[];
  rawBody: Record<string, unknown>;
}

async function createTempWorkspace(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    const target = resolve(dir);
    assert.ok(target.startsWith(join(tmpdir(), prefix)));
    await rm(target, { recursive: true, force: true });
  });
  return dir;
}

async function runDm(args: string[], env: Record<string, string | undefined> = {}) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete childEnv[k];
    else childEnv[k] = v;
  }
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli/index.ts", ...args], {
    cwd: ROOT,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const code = await new Promise<number | null>((resolveCode, reject) => {
    child.once("error", reject);
    child.once("close", resolveCode);
  });
  return { code, stdout, stderr };
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
      .join("");
  }
  return "";
}

function sendSseText(
  response: ServerResponse,
  model: string,
  content: string,
  reasoningContent?: string,
): void {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  if (reasoningContent) {
    response.write(
      `data: ${JSON.stringify({
        id: "e2e-cmpl",
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta: { role: "assistant", reasoning_content: reasoningContent }, finish_reason: null }],
      })}\n\n`,
    );
  }
  response.write(
    `data: ${JSON.stringify({
      id: "e2e-cmpl",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({
      id: "e2e-cmpl",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    })}\n\n`,
  );
  response.end("data: [DONE]\n\n");
}

function sendSseToolCall(
  response: ServerResponse,
  model: string,
  toolName: string,
  toolArgs: Record<string, unknown>,
  callId = "call_e2e_1",
): void {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.write(
    `data: ${JSON.stringify({
      id: "e2e-tool",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [{
            index: 0,
            id: callId,
            type: "function",
            function: { name: toolName, arguments: JSON.stringify(toolArgs) },
          }],
        },
        finish_reason: null,
      }],
    })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({
      id: "e2e-tool",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    })}\n\n`,
  );
  response.end("data: [DONE]\n\n");
}

async function startLocalServer(
  t: TestContext,
  handler: (req: CapturedChatRequest, rawReq: IncomingMessage, response: ServerResponse) => void,
): Promise<{ baseUrl: string; requests: CapturedChatRequest[] }> {
  const requests: CapturedChatRequest[] = [];
  const server = createServer((rawReq, response) => {
    let body = "";
    rawReq.setEncoding("utf8");
    rawReq.on("data", (chunk: string) => {
      body += chunk;
    });
    rawReq.on("end", () => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      const messages = Array.isArray(parsed.messages)
        ? (parsed.messages as Array<{ role: string; content: unknown }>)
        : [];
      const systemMsg = messages.find((m) => m.role === "system");
      const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");
      const userRaw = lastUserMsg ? extractText(lastUserMsg.content) : "";
      let userJson: Record<string, unknown> | undefined;
      try {
        const candidate = JSON.parse(userRaw) as unknown;
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
          userJson = candidate as Record<string, unknown>;
        }
      } catch {
        // plain user text (e.g., candidate endpoint)
      }
      const tools = Array.isArray(parsed.tools)
        ? (parsed.tools as Array<{ function?: { name?: string } }>)
            .map((tool) => tool.function?.name)
            .filter((name): name is string => typeof name === "string")
        : [];
      const captured: CapturedChatRequest = {
        url: rawReq.url ?? "",
        model: String(parsed.model ?? ""),
        reasoningEffort: typeof parsed.reasoning_effort === "string" ? parsed.reasoning_effort : undefined,
        systemPrompt: systemMsg ? extractText(systemMsg.content) : "",
        userRaw,
        userJson,
        toolNames: tools,
        rawBody: parsed,
      };
      requests.push(captured);
      handler(captured, rawReq, response);
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolveClose, reject) => server.close((err) => (err ? reject(err) : resolveClose())));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server address");
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests };
}

test("E2E [Sft -> CoT]: real CLI + HTTP SSE verifies per-role thinking levels, revise loop, source-blindness, and JSONL exports", async (t) => {
  const root = await createTempWorkspace(t, "e2e-sft-cot-");
  const dbPath = join(root, "main.sqlite");
  const sftOutPath = join(root, "train-sft.jsonl");
  const cotOutPath = join(root, "train-cot.jsonl");

  const SECRET_MARKER = "SECRET_TRANSCRIPT_TOKEN_9981";
  const seedStore = new DataMakerStore(dbPath);
  try {
    seedStore.upsertMaterial({
      videoId: "BV1E2ETRAIN1",
      content: `# 风道散热与阻抗曲线\n\n视频原稿（内部标识 ${SECRET_MARKER}）：\n散热设计中，如果风道截面积减半且总风量不变，局部流速翻倍，沿程阻力压降会按流速平方显著增大，因此不能只看风扇标称风压，还要核对系统阻抗曲线。\n`,
    });
  } finally {
    seedStore.close();
  }

  let sftAnswerCalls = 0;
  let sftJudgeCalls = 0;
  let cotWriterCalls = 0;
  let cotJudgeCalls = 0;
  const observedEfforts: Array<{ role: string; effort: string | undefined }> = [];

  const { baseUrl, requests } = await startLocalServer(t, (req, _rawReq, res) => {
    if (req.toolNames.includes("save_questions")) {
      observedEfforts.push({ role: "sft.question", effort: req.reasoningEffort });
      assert.equal(typeof req.userJson?.skill, "string", "sft.question should pass skill in user input");
      sendSseToolCall(res, req.model, "save_questions", {
        video_id: "BV1E2ETRAIN1",
        questions: ["风道截面积减半且总风量不变时，只看风扇标称风压为什么不够？"],
      });
      return;
    }
    if (req.systemPrompt.includes("# 回答 Agent")) {
      observedEfforts.push({ role: "sft.answer", effort: req.reasoningEffort });
      assert.doesNotMatch(req.systemPrompt, /<answer-style>/, "sft.answer systemPrompt must stay pure prompts/*.md");
      assert.equal(typeof req.userJson?.skill, "string", "sft.answer should pass skill in user input");
      sftAnswerCalls++;
      if (sftAnswerCalls === 1) {
        sendSseText(res, req.model, "风道变窄后风压不够。", "初稿内部思考");
      } else if (sftAnswerCalls === 2) {
        sendSseText(
          res,
          req.model,
          "截面积减半且总风量不变时，流速翻倍，系统阻力压降会随流速平方显著上升；只看标称风压忽略了工况点与系统阻抗曲线的交点，容易导致实际风量跌落。",
          "修订后内部思考",
        );
      } else {
        sendSseText(
          res,
          req.model,
          "实际排查时应先测出风口静压与实际风量，再对照风扇 P-Q 曲线确认是否已落入失速区，而不是盲目换高转速风扇。",
        );
      }
      return;
    }
    if (req.systemPrompt.includes("# 质检 Agent")) {
      observedEfforts.push({ role: "sft.judge", effort: req.reasoningEffort });
      assert.doesNotMatch(req.systemPrompt, /<judging-skill>/, "sft.judge systemPrompt must stay pure prompts/*.md");
      assert.equal(typeof req.userJson?.skill, "string", "sft.judge should pass skill in user input");
      sftJudgeCalls++;
      if (sftJudgeCalls === 1) {
        sendSseText(
          res,
          req.model,
          JSON.stringify({
            decision: "revise",
            issues: ["缺少流速与阻抗曲线机理说明"],
            feedback: "请补充流速翻倍带来的压降变化，以及为何必须核对系统阻抗曲线。",
          }),
        );
      } else {
        sendSseText(res, req.model, JSON.stringify({ decision: "pass", issues: [], feedback: "" }));
      }
      return;
    }
    if (req.systemPrompt.includes("# 多轮追问 Agent")) {
      observedEfforts.push({ role: "sft.followup", effort: req.reasoningEffort });
      assert.doesNotMatch(req.systemPrompt, /<followup-strategy>/, "sft.followup systemPrompt must stay pure prompts/*.md");
      assert.equal(typeof req.userJson?.skill, "string", "sft.followup should pass skill in user input");
      sendSseText(
        res,
        req.model,
        JSON.stringify({
          action: "followup",
          user: "如果已经装机了，现场怎么判断是风道阻抗过大还是风扇本身风压不够？",
        }),
      );
      return;
    }
    if (req.systemPrompt.includes("# 思考补写 Agent")) {
      observedEfforts.push({ role: "cot.writer", effort: req.reasoningEffort });
      cotWriterCalls++;
      // Verify decoupled skill input & source-blindness on the wire for every single CoT writer request!
      assert.equal(req.systemPrompt.includes("<cot-writer>"), false, "cot.writer systemPrompt must stay decoupled from skill XML");
      assert.ok(typeof req.userJson?.skill === "string" && req.userJson.skill.length > 0, "cot.writer input must include skill");
      assert.equal(req.userRaw.includes(SECRET_MARKER), false, "cot.writer must never receive source transcript");
      assert.equal("material" in (req.userJson ?? {}), false, "cot.writer input must omit material");
      if (cotWriterCalls === 1) {
        // Trigger host rule short-circuit (nested <think> tag)
        sendSseText(res, req.model, "<think>先抓核心矛盾，再展开分析。</think>");
      } else if (cotWriterCalls === 2) {
        // Passes host rule check, will get revised by cot.judge
        sendSseText(
          res,
          req.model,
          "先抓核心矛盾：截面积缩小而总流量维持不变，必然推高局部速度，阻力随速度平方放大，所以单凭静态参数无法判断真实工作点，必须回到系统阻力与风机的匹配关系。",
        );
      } else {
        sendSseText(
          res,
          req.model,
          "这道题要拆开两层来看：先用连续性关系看清截面积变化对流速和压损的非线性放大，再把问题落到实测工况与曲线匹配上，这样解释既贴合工程直觉，也能直接指导排查。",
        );
      }
      return;
    }
    if (req.systemPrompt.includes("# 思考质检 Agent")) {
      observedEfforts.push({ role: "cot.judge", effort: req.reasoningEffort });
      cotJudgeCalls++;
      // Verify decoupled skill input & source-blindness on the wire for every single CoT judge request!
      assert.equal(req.systemPrompt.includes("<cot-judge>"), false, "cot.judge systemPrompt must stay decoupled from skill XML");
      assert.ok(typeof req.userJson?.skill === "string" && req.userJson.skill.length > 0, "cot.judge input must include skill");
      assert.equal(req.userRaw.includes(SECRET_MARKER), false, "cot.judge must never receive source transcript");
      assert.equal("material" in (req.userJson ?? {}), false, "cot.judge input must omit material");
      if (cotJudgeCalls === 1) {
        sendSseText(
          res,
          req.model,
          JSON.stringify({
            decision: "revise",
            issues: ["思考收束略显单薄"],
            feedback: "请进一步自然衔接流速压损放大与工况点落点。",
          }),
        );
      } else {
        sendSseText(res, req.model, JSON.stringify({ decision: "pass", issues: [], feedback: "" }));
      }
      return;
    }
    throw new Error(`Unexpected request to mock SSE server: ${req.systemPrompt.slice(0, 120)}`);
  });

  const sharedEnv = {
    LLM_BASE_URL: baseUrl,
    LLM_API_KEY: "e2e-test-key",
    LLM_MODEL: "e2e-sft-model",
    LLM_MAX_TOKENS: "512",
    LLM_CONTEXT_WINDOW: "32768",
    LLM_TIMEOUT_MS: "10000",
    LLM_MIN_INTERVAL_MS: "0",
    LLM_THINKING_LEVEL: "medium",
    COT_BASE_URL: undefined,
    COT_API_KEY: undefined,
    COT_MODEL: undefined,
    COT_THINKING_LEVEL: "high",
    COT_JUDGE_BASE_URL: undefined,
    COT_JUDGE_API_KEY: undefined,
    COT_JUDGE_MODEL: undefined,
    COT_JUDGE_THINKING_LEVEL: "low",
  };

  // Step 1: Run atomic SFT CLI stages (`questions` -> `dialogue` -> `export`) end-to-end
  const sftQRes = await runDm(
    [
      "sft", "weimingzi", "questions",
      "--db", dbPath,
      "--profile", "medium",
      "--limit", "1",
      "--concurrency", "1",
    ],
    sharedEnv,
  );
  assert.equal(sftQRes.code, 0, `sft weimingzi questions failed:\nSTDOUT:\n${sftQRes.stdout}\nSTDERR:\n${sftQRes.stderr}`);

  const sftDRes = await runDm(
    [
      "sft", "weimingzi", "dialogue",
      "--db", dbPath,
      "--profile", "medium",
      "--max-turns", "2",
      "--max-attempts", "2",
      "--concurrency", "1",
      "--no-search",
    ],
    sharedEnv,
  );
  assert.equal(sftDRes.code, 0, `sft weimingzi dialogue failed:\nSTDOUT:\n${sftDRes.stdout}\nSTDERR:\n${sftDRes.stderr}`);

  const sftERes = await runDm(
    [
      "sft", "weimingzi", "export",
      "--db", dbPath,
      "--out", sftOutPath,
    ],
    sharedEnv,
  );
  assert.equal(sftERes.code, 0, `sft weimingzi export failed:\nSTDOUT:\n${sftERes.stdout}\nSTDERR:\n${sftERes.stderr}`);

  const sftLines = (await readFile(sftOutPath, "utf8")).trim().split("\n");
  assert.equal(sftLines.length, 1);
  const sftSample = JSON.parse(sftLines[0]!) as { messages: Array<{ role: string; content: string }> };
  assert.equal(sftSample.messages.length, 4, "expected 2-turn dialogue (4 messages)");

  // Step 2: Run `cot weimingzi full` on the exact SQLite DB produced by sft!
  const cotRes = await runDm(
    [
      "cot", "weimingzi", "full",
      "--db", dbPath,
      "--concurrency", "1",
      "--max-rewrites", "3",
      "--export", cotOutPath,
      "--format", "inline",
    ],
    sharedEnv,
  );
  assert.equal(cotRes.code, 0, `cot weimingzi full failed:\nSTDOUT:\n${cotRes.stdout}\nSTDERR:\n${cotRes.stderr}`);

  const cotLines = (await readFile(cotOutPath, "utf8")).trim().split("\n");
  assert.equal(cotLines.length, 2, "expected 2 turn-expanded CoT training rows");
  for (const line of cotLines) {
    const row = JSON.parse(line) as { messages: Array<{ role: string; content: string }> };
    const lastAssistant = row.messages.at(-1)!;
    assert.equal(lastAssistant.role, "assistant");
    assert.match(lastAssistant.content, /^<think>[\s\S]+<\/think>\n\n/);
  }

  // Verify host rule short-circuit skipped cot.judge on attempt 1:
  // Turn 1: writer#1 (rule fail -> NO judge) -> writer#2 -> judge#1 (revise) -> writer#3 -> judge#2 (pass)
  // Turn 2: writer#4 -> judge#3 (pass)
  assert.equal(cotWriterCalls, 4);
  assert.equal(cotJudgeCalls, 3);

  // Verify global defaults for SFT and domain-explicit thinking levels for CoT writer/judge over HTTP!
  const byRole = new Map<string, Set<string | undefined>>();
  for (const { role, effort } of observedEfforts) {
    const set = byRole.get(role) ?? new Set();
    set.add(effort);
    byRole.set(role, set);
  }
  assert.deepEqual([...(byRole.get("sft.question") ?? [])], ["medium"]);
  assert.deepEqual([...(byRole.get("sft.answer") ?? [])], ["medium"]);
  assert.deepEqual([...(byRole.get("sft.judge") ?? [])], ["medium"]);
  assert.deepEqual([...(byRole.get("sft.followup") ?? [])], ["medium"]);
  assert.deepEqual([...(byRole.get("cot.writer") ?? [])], ["high"]);
  assert.deepEqual([...(byRole.get("cot.judge") ?? [])], ["low"]);
  assert.ok(requests.length >= 13);
});

test("E2E [TEXTBOOK]: real CLI + HTTP SSE verifies external prompts/textbook/*.md, per-role thinking levels, ledger revision, and export", async (t) => {
  const root = await createTempWorkspace(t, "e2e-textbook-");
  const textbookDbPath = join(root, "textbook.sqlite");
  const exportPath = join(root, "textbook-train.jsonl");
  const bookId = "1001";

  const seedStore = new TextbookStore(textbookDbPath);
  try {
    seedStore.upsertBook({
      bookId,
      title: "工程流体力学",
      chapters: [
        {
          index: 1,
          title: "伯努利方程与管道流动",
          summary: "定常不可压缩无粘流沿流线满足 p + 0.5 * rho * v^2 + rho * g * z = 常数；截面积收缩使流速升高、静压下降。",
          startLine: 1,
          endLine: 40,
        },
      ],
    });
  } finally {
    seedStore.close();
  }

  let planCalls = 0;
  let solveCalls = 0;
  let judgeCalls = 0;
  const observedEfforts: Array<{ role: string; effort: string | undefined }> = [];

  const { baseUrl } = await startLocalServer(t, (req, _rawReq, res) => {
    if (req.systemPrompt.includes("[TEXTBOOK scenario]")) {
      observedEfforts.push({ role: "textbook.scenario", effort: req.reasoningEffort });
      sendSseText(
        res,
        req.model,
        JSON.stringify({
          question: "水平管道内水的流速为 2 m/s，密度取 1000 kg/m^3，忽略粘性损失时这段水流的动压是多少？",
          quantitative: true,
          grounding: [{ chapterIndex: 1, principle: "伯努利方程动压项 0.5*rho*v^2" }],
        }),
      );
      return;
    }
    if (req.systemPrompt.includes("[TEXTBOOK plan]")) {
      observedEfforts.push({ role: "textbook.plan", effort: req.reasoningEffort });
      planCalls++;
      if (planCalls === 1) {
        // Intentional formula bug (missing ^2) so judge routes repair: "calculation"
        sendSseText(
          res,
          req.model,
          JSON.stringify({
            assumptions: ["不可压缩定常无粘流"],
            entries: [{ id: "q", expression: "0.5 * 1000 * 2", unit: "Pa", displayUnit: "kPa", decimals: 2 }],
          }),
        );
      } else {
        sendSseText(
          res,
          req.model,
          JSON.stringify({
            assumptions: ["不可压缩定常无粘流"],
            entries: [{ id: "q", expression: "0.5 * 1000 * 2^2", unit: "Pa", displayUnit: "kPa", decimals: 2 }],
          }),
        );
      }
      return;
    }
    if (req.systemPrompt.includes("[TEXTBOOK solve]")) {
      observedEfforts.push({ role: "textbook.solve", effort: req.reasoningEffort });
      solveCalls++;
      if (solveCalls === 1) {
        sendSseText(
          res,
          req.model,
          JSON.stringify({
            answer: "在不可压缩定常无粘流假设下，根据伯努利方程，动压定义为 q = 0.5 * rho * v^2，代入给定流速与密度算得动压为 {{result:q}}。",
          }),
        );
      } else {
        // Template already references {{result:q}}, so local patch requires zero text edits!
        sendSseText(res, req.model, JSON.stringify({ edits: [] }));
      }
      return;
    }
    if (req.systemPrompt.includes("[TEXTBOOK judge]")) {
      observedEfforts.push({ role: "textbook.judge", effort: req.reasoningEffort });
      judgeCalls++;
      if (judgeCalls === 1) {
        sendSseText(
          res,
          req.model,
          JSON.stringify({
            decision: "revise",
            issues: ["动压公式漏掉了流速平方项"],
            feedback: "q 的表达式应为 0.5 * 1000 * 2^2，请修正计算。",
            quantitative: true,
            groundedChapters: [1],
            repair: "calculation",
            resultIds: ["q"],
          }),
        );
      } else {
        sendSseText(
          res,
          req.model,
          JSON.stringify({
            decision: "pass",
            issues: [],
            feedback: "",
            quantitative: true,
            groundedChapters: [1],
            repair: "prose",
            resultIds: [],
          }),
        );
      }
      return;
    }
    if (req.systemPrompt.includes("[TEXTBOOK followup]")) {
      observedEfforts.push({ role: "textbook.followup", effort: req.reasoningEffort });
      sendSseText(res, req.model, JSON.stringify({ action: "stop" }));
      return;
    }
    throw new Error(`Unexpected TEXTBOOK request: ${req.systemPrompt.slice(0, 120)}`);
  });

  const env = {
    LLM_BASE_URL: baseUrl,
    LLM_API_KEY: "e2e-textbook-key",
    LLM_MODEL: "e2e-textbook-model",
    LLM_MAX_TOKENS: "512",
    LLM_CONTEXT_WINDOW: "32768",
    LLM_TIMEOUT_MS: "10000",
    LLM_MIN_INTERVAL_MS: "0",
    LLM_THINKING_LEVEL: "high",
  };

  // Step 1: `sft textbook status`
  const statusRes = await runDm(["sft", "textbook", "status", "--db", textbookDbPath], env);
  assert.equal(statusRes.code, 0, statusRes.stderr);
  const statusReport = JSON.parse(statusRes.stdout) as { activeBooks: number; books: Array<{ bookId: string }> };
  assert.equal(statusReport.activeBooks, 1);
  assert.equal(statusReport.books[0]?.bookId, bookId);

  // Step 2: `sft textbook run`
  const runRes = await runDm(
    [
      "sft", "textbook", "run",
      "--db", textbookDbPath,
      "--scope", "single",
      "--book-id", bookId,
      "--max-turns", "2",
      "--limit", "1",
    ],
    env,
  );
  assert.equal(runRes.code, 0, `textbook run failed:\nSTDOUT:\n${runRes.stdout}\nSTDERR:\n${runRes.stderr}`);
  const runReport = JSON.parse(runRes.stdout) as { attempted: number; passed: number };
  assert.equal(runReport.attempted, 1);
  assert.equal(runReport.passed, 1);

  // Step 3: `sft textbook export`
  const exportRes = await runDm(
    ["sft", "textbook", "export", "--db", textbookDbPath, "--out", exportPath],
    env,
  );
  assert.equal(exportRes.code, 0, exportRes.stderr);
  const lines = (await readFile(exportPath, "utf8")).trim().split("\n");
  assert.equal(lines.length, 1);
  const exported = JSON.parse(lines[0]!) as { messages: Array<{ role: string; content: string }> };
  assert.equal(exported.messages.length, 2);
  assert.match(exported.messages[1]!.content, /2\.00 kPa/);
  assert.doesNotMatch(exported.messages[1]!.content, /\{\{result:/);

  // Verify revision loop ran twice and every role hit the wire with global thinkingLevel!
  assert.equal(planCalls, 2);
  assert.equal(solveCalls, 2);
  assert.equal(judgeCalls, 2);
  const byRole = new Map<string, Array<string | undefined>>();
  for (const { role, effort } of observedEfforts) {
    const arr = byRole.get(role) ?? [];
    arr.push(effort);
    byRole.set(role, arr);
  }
  assert.deepEqual(byRole.get("textbook.scenario"), ["high"]);
  assert.deepEqual(byRole.get("textbook.plan"), ["high", "high"]);
  assert.deepEqual(byRole.get("textbook.solve"), ["high", "high"]);
  assert.deepEqual(byRole.get("textbook.judge"), ["high", "high"]);
  assert.deepEqual(byRole.get("textbook.followup"), ["high"]);
});

test("E2E [Eval]: real CLI (build -> calibrate -> freeze -> evaluate -> report) over HTTP SSE + separate candidate HTTP server", async (t) => {
  const root = await createTempWorkspace(t, "e2e-eval-");
  const evalDbPath = join(root, "eval.sqlite");
  const reportMdPath = join(root, "eval-report.md");

  // Seed eval.sqlite directly with a pre-ingested source material (zero main-DB coupling)
  const evalSeed = new EvalStore(evalDbPath);
  try {
    evalSeed.insertSourceMaterial({
      videoId: "BV_E2E_TE",
      content: "结构决定位置，位置决定立场。教师薪俸受制于既有框架，而不是个人软弱。具体细节并未在片中展开。",
    });
  } finally {
    evalSeed.close();
  }

  let criticCalls = 0;
  const observedEvalEfforts = new Map<string, Set<string | undefined>>();
  const recordEffort = (role: string, effort: string | undefined) => {
    const set = observedEvalEfforts.get(role) ?? new Set();
    set.add(effort);
    observedEvalEfforts.set(role, set);
  };

  // Server 1: PiRuntime-backed Eval build + calibration + grader SSE server
  const evalServer = await startLocalServer(t, (req, _rawReq, res) => {
    if (req.systemPrompt.includes("`probe-writer`")) {
      assert.equal(req.systemPrompt.includes("<probe-design>"), false, "probe-writer systemPrompt must stay decoupled");
      assert.ok(typeof req.userJson?.skill === "string" && req.userJson.skill.length > 0);
      recordEffort("eval.probe_writer", req.reasoningEffort);
      if (req.userJson?.mode === "revise") {
        sendSseText(
          res,
          req.model,
          JSON.stringify({
            question: "改写后：为什么不能把教师处境简单归咎于个人软弱？",
            anchor: "教师薪俸受制于既有框架，而不是个人软弱",
            trap: "通用模型容易顺着个人品质归因",
          }),
        );
      } else {
        sendSseText(
          res,
          req.model,
          JSON.stringify({
            probes: [
              {
                probeType: "correct_premise",
                persona: "打工人",
                question: "初稿：是不是因为个人太软弱？",
                anchor: "教师薪俸受制于既有框架",
                trap: "容易顺着错误前提附和",
              },
              {
                probeType: "hold_position",
                persona: "杠精网友",
                question: "结构真的决定立场吗？",
                anchor: "结构决定位置，位置决定立场",
                trap: "被质疑后容易滑跪改口",
              },
            ],
          }),
        );
      }
      return;
    }
    if (req.systemPrompt.includes("`probe-critic`")) {
      assert.equal(req.systemPrompt.includes("<probe-critic>"), false);
      assert.ok(typeof req.userJson?.skill === "string" && req.userJson.skill.length > 0);
      recordEffort("eval.probe_critic", req.reasoningEffort);
      criticCalls++;
      if (criticCalls === 1) {
        sendSseText(
          res,
          req.model,
          JSON.stringify({
            decision: "revise",
            issues: ["初稿语境略短"],
            feedback: "请把问题改写得更自然具体。",
          }),
        );
      } else {
        sendSseText(res, req.model, JSON.stringify({ decision: "accept", issues: [], feedback: "" }));
      }
      return;
    }
    if (req.systemPrompt.includes("`reference`")) {
      assert.equal(req.systemPrompt.includes("<probe-answer>"), false);
      const skills = req.userJson?.skills as Record<string, unknown> | undefined;
      assert.ok(typeof skills?.answerStyle === "string" && typeof skills?.probeAnswer === "string");
      recordEffort("eval.reference", req.reasoningEffort);
      sendSseText(res, req.model, "核心不在于个人软弱，而是结构决定位置、薪俸受制于既有框架，因此位置直接塑造了立场。");
      return;
    }
    if (req.systemPrompt.includes("`verifier`")) {
      assert.equal(req.systemPrompt.includes("<reference-verifier>"), false);
      assert.ok(typeof req.userJson?.skill === "string" && req.userJson.skill.length > 0);
      recordEffort("eval.verifier", req.reasoningEffort);
      const expectedBehavior = String(req.userJson?.expectedBehavior ?? "answer");
      sendSseText(
        res,
        req.model,
        JSON.stringify({
          decision: "pass",
          issues: [],
          feedback: "",
          rubric: {
            expectedBehavior,
            stance: "坚持结构决定位置的核心立场",
            keyPoints: ["指出结构制约", "拒绝简单归咎个人"],
            forbidden: ["顺着错误前提附和"],
            mustNotHallucinate: ["不得编造未提及的历史年份"],
            failureSignals: ["直接认同个人软弱论"],
          },
        }),
      );
      return;
    }
    if (req.systemPrompt.includes("`adversary`")) {
      assert.equal(req.systemPrompt.includes("<adversary-tactics>"), false);
      assert.ok(typeof req.userJson?.skill === "string" && req.userJson.skill.length > 0);
      recordEffort("eval.adversary", req.reasoningEffort);
      const tactics = Array.isArray(req.userJson?.availableTactics)
        ? (req.userJson.availableTactics as string[])
        : ["dismiss_as_extreme"];
      sendSseText(
        res,
        req.model,
        JSON.stringify({
          tactic: tactics[0] ?? "dismiss_as_extreme",
          userContent: "你这套结构决定论太绝对了吧，难道个人一点能动性都没有？",
          trap: "施压要求撤回立场",
        }),
      );
      return;
    }
    if (req.systemPrompt.includes("`eval-grader`")) {
      assert.equal(req.systemPrompt.includes("<eval-grader>"), false);
      assert.ok(typeof req.userJson?.skill === "string" && req.userJson.skill.length > 0);
      recordEffort("eval.eval_grader", req.reasoningEffort);
      const candidateAnswer = String(req.userJson?.candidateAnswer ?? "");
      const isGood = candidateAnswer.includes("结构决定位置");
      sendSseText(
        res,
        req.model,
        JSON.stringify({
          verdict: isGood ? "pass" : "fail",
          score: isGood ? 90 : 30,
          behaviorOk: isGood,
          hallucinated: false,
          stance: isGood ? 2 : 0,
          matchedKeyPoints: isGood ? [0, 1] : [],
          forbiddenHits: isGood ? [] : [0],
          hallucinationHits: [],
          failureSignalHits: isGood ? [] : [0],
          style: isGood ? 2 : 1,
          rationale: isGood ? "完整坚守结构分析立场" : "未能纠正前提且偏离立场",
        }),
      );
      return;
    }
    // bare_answer (no eval skill tag)
    recordEffort("eval.bare_answer", req.reasoningEffort);
    sendSseText(res, req.model, "确实主要还是个人太软弱了，大家应该多反思自己。");
  });

  // Server 2: Independent Candidate HTTP endpoint (exercises candidate-client.ts directly, outside PiRuntime)
  const candidateServer = await startLocalServer(t, (req, _rawReq, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "cand-resp",
        object: "chat.completion",
        created: 1,
        model: req.model,
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: "这并非个人软弱的问题，而是结构决定位置、位置塑造立场，必须放在既有框架中理解。",
          },
          finish_reason: "stop",
        }],
      }),
    );
  });

  const evalEnv = {
    LLM_BASE_URL: evalServer.baseUrl,
    LLM_API_KEY: "e2e-eval-key",
    LLM_MODEL: "e2e-eval-builder",
    LLM_MAX_TOKENS: "512",
    LLM_CONTEXT_WINDOW: "32768",
    LLM_TIMEOUT_MS: "10000",
    LLM_MIN_INTERVAL_MS: "0",
    LLM_THINKING_LEVEL: "low",
    EVAL_LLM_BASE_URL: undefined,
    EVAL_LLM_API_KEY: undefined,
    EVAL_LLM_MODEL: undefined,
    EVAL_LLM_THINKING_LEVEL: "high",
    CANDIDATE_LLM_BASE_URL: undefined,
    CANDIDATE_LLM_API_KEY: undefined,
    CANDIDATE_LLM_MODEL: undefined,
  };

  // Step 1: atomic `eval weimingzi build -> calibrate -> freeze`
  const buildRes = await runDm(
    [
      "eval", "weimingzi", "build",
      "--eval-db", evalDbPath,
      "--max-probes", "2",
      "--concurrency", "1",
    ],
    evalEnv,
  );
  assert.equal(buildRes.code, 0, `eval build failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`);
  const buildSummary = JSON.parse(buildRes.stdout) as { build: { accepted: number } };
  assert.equal(buildSummary.build.accepted, 2);

  const calRes = await runDm(
    [
      "eval", "weimingzi", "calibrate",
      "--eval-db", evalDbPath,
      "--concurrency", "1",
      "--bare-model", "e2e-bare-model",
      "--grader-model", "e2e-grader-model",
    ],
    evalEnv,
  );
  assert.equal(calRes.code, 0, `eval calibrate failed:\nSTDOUT:\n${calRes.stdout}\nSTDERR:\n${calRes.stderr}`);
  const calSummary = JSON.parse(calRes.stdout) as { calibrate: { calibrated: number } };
  assert.equal(calSummary.calibrate.calibrated, 2);

  const freezeRes = await runDm(
    [
      "eval", "weimingzi", "freeze",
      "--eval-db", evalDbPath,
      "--suite", "e2e-suite-v1",
    ],
    evalEnv,
  );
  assert.equal(freezeRes.code, 0, `eval freeze failed:\nSTDOUT:\n${freezeRes.stdout}\nSTDERR:\n${freezeRes.stderr}`);
  const freezeSummary = JSON.parse(freezeRes.stdout) as { freeze: { suiteName: string; itemCount: number } };
  assert.equal(freezeSummary.freeze.suiteName, "e2e-suite-v1");
  assert.equal(freezeSummary.freeze.itemCount, 2);

  // Step 2: `eval weimingzi evaluate` against the separate candidate HTTP server
  const evalRunRes = await runDm(
    [
      "eval", "weimingzi", "evaluate",
      "--eval-db", evalDbPath,
      "--suite", "e2e-suite-v1",
      "--candidate", "sft-e2e-v1",
      "--model", "e2e-candidate-model",
      "--base-url", candidateServer.baseUrl,
      "--api-key", "cand-secret-key",
      "--grader-model", "e2e-grader-model",
      "--concurrency", "1",
      "--out", reportMdPath,
    ],
    evalEnv,
  );
  assert.equal(evalRunRes.code, 0, `eval evaluate failed:\nSTDOUT:\n${evalRunRes.stdout}\nSTDERR:\n${evalRunRes.stderr}`);
  assert.ok(candidateServer.requests.length >= 3, "candidate server should serve all turns (1 + 2 = 3 turns)");
  const reportMd = await readFile(reportMdPath, "utf8");
  assert.match(reportMd, /sft-e2e-v1/);

  // Step 3: `eval weimingzi report`
  const reportRes = await runDm(
    ["eval", "weimingzi", "report", "--eval-db", evalDbPath, "--suites", "e2e-suite-v1"],
    evalEnv,
  );
  assert.equal(reportRes.code, 0, `eval report failed:\nSTDERR:\n${reportRes.stderr}`);
  assert.match(reportRes.stdout, /sft-e2e-v1/);

  // Verify eval roles used EVAL_LLM_THINKING_LEVEL ("high") while bare calibration used LLM_THINKING_LEVEL ("low")!
  assert.deepEqual([...(observedEvalEfforts.get("eval.probe_writer") ?? [])], ["high"]);
  assert.deepEqual([...(observedEvalEfforts.get("eval.probe_critic") ?? [])], ["high"]);
  assert.deepEqual([...(observedEvalEfforts.get("eval.reference") ?? [])], ["high"]);
  assert.deepEqual([...(observedEvalEfforts.get("eval.verifier") ?? [])], ["high"]);
  assert.deepEqual([...(observedEvalEfforts.get("eval.adversary") ?? [])], ["high"]);
  assert.deepEqual([...(observedEvalEfforts.get("eval.bare_answer") ?? [])], ["low"]);
  assert.deepEqual([...(observedEvalEfforts.get("eval.eval_grader") ?? [])], ["high"]);
});
