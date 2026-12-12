import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  callRole,
  createLogger,
  createPiClient,
  noopLogger,
  readEngineConfig,
  readLogConfig,
  redactLogValue,
  sanitizeEngineConfig,
  type EngineConfig,
  type LogEntry,
  type PiClient,
} from "../src/engine/index.js";
import { PROJECT_ROOT } from "../src/shared/paths.js";
import { bindRolePrompt, defineRole } from "../src/shared/prompt-loader.js";

async function startMockSseServer(
  t: TestContext,
  handler: (body: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => void,
): Promise<string> {
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { raw += chunk; });
    req.on("end", () => {
      handler(JSON.parse(raw) as Record<string, unknown>, req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  return `http://127.0.0.1:${addr.port}/v1`;
}

function sendSseCompletion(res: ServerResponse, options: { text: string; reasoning?: string }): void {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  if (options.reasoning) {
    res.write(
      `data: ${JSON.stringify({
        id: "cmpl-engine",
        object: "chat.completion.chunk",
        created: 1,
        model: "fixture-model",
        choices: [{ index: 0, delta: { role: "assistant", reasoning_content: options.reasoning }, finish_reason: null }],
      })}\n\n`,
    );
  }
  res.write(
    `data: ${JSON.stringify({
      id: "cmpl-engine",
      object: "chat.completion.chunk",
      created: 1,
      model: "fixture-model",
      choices: [{ index: 0, delta: { role: "assistant", content: options.text }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: "cmpl-engine",
      object: "chat.completion.chunk",
      created: 1,
      model: "fixture-model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
}

test("PiClient accepts per-call model/thinking/maxTokens/timeout overrides, falls back to global defaults, and logs lifecycle", async (t) => {
  const seenBodies: Array<{ auth?: string; body: Record<string, unknown> }> = [];
  const baseUrl = await startMockSseServer(t, (body, req, res) => {
    seenBodies.push({ auth: req.headers.authorization, body });
    sendSseCompletion(res, {
      reasoning: "step 1: isolate invariants; step 2: answer concisely.",
      text: "final verified answer",
    });
  });

  const cfg: EngineConfig = {
    endpoint: {
      baseUrl,
      modelId: "fixture-default",
      apiKey: "secret-default-key",
      contextWindow: 32768,
      minIntervalMs: 0,
    },
    maxTokens: 256,
    timeoutMs: 5000,
    thinkingLevel: "high",
  };

  const sanitized = sanitizeEngineConfig(cfg);
  assert.equal("apiKey" in sanitized.endpoint, false);
  assert.equal(sanitized.endpoint.modelId, "fixture-default");
  assert.equal(sanitized.maxTokens, 256);

  const entries: LogEntry[] = [];
  const logger = createLogger({
    level: "debug",
    stderr: false,
    sink: (entry) => entries.push(entry),
  });

  const client = createPiClient(cfg, { logger });

  // Call 1: uses global defaults with per-call thinkingLevel override
  const res1 = await client.execute({
    roleId: "sft.answer",
    systemPrompt: "you are helpful",
    input: { question: "what is 2+2?" },
    thinkingLevel: "low",
  });
  assert.equal(res1.text, "final verified answer");
  assert.equal(res1.reasoningText, "step 1: isolate invariants; step 2: answer concisely.");
  assert.equal(seenBodies[0]?.body.model, "fixture-default");
  assert.equal(seenBodies[0]?.body.max_tokens, 256);
  assert.equal(seenBodies[0]?.body.reasoning_effort, "low");
  assert.equal(seenBodies[0]?.auth, "Bearer secret-default-key");

  // Call 2: defines its own model, apiKey, maxTokens, thinkingLevel, timeoutMs directly on the Pi call
  const res2 = await client.execute({
    roleId: "cot.judge",
    systemPrompt: "judge strictly",
    input: { answer: "4" },
    modelId: "fixture-judge",
    apiKey: "secret-judge-key",
    maxTokens: 128,
    thinkingLevel: "off",
    timeoutMs: 4000,
  });
  assert.equal(res2.text, "final verified answer");
  assert.equal(seenBodies[1]?.body.model, "fixture-judge");
  assert.equal(seenBodies[1]?.body.max_tokens, 128);
  assert.equal(seenBodies[1]?.auth, "Bearer secret-judge-key");
  assert.equal(seenBodies[1]?.body.reasoning_effort, undefined);

  // Logger recorded structured start/done events without ever exposing apiKey
  assert.ok(entries.some((e) => e.message === "pi.call.start" && e.fields?.roleId === "sft.answer"));
  assert.ok(entries.some((e) => e.message === "pi.call.done" && e.fields?.modelId === "fixture-judge"));
  assert.equal(JSON.stringify(entries).includes("secret-default-key"), false);
  assert.equal(JSON.stringify(entries).includes("secret-judge-key"), false);
});

test("Logger supports level filtering, child bindings, secret redaction, JSONL file sink, and env config", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "engine-logger-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const logFile = join(dir, "nested", "run.jsonl");
  const captured: LogEntry[] = [];
  const baseLogger = createLogger({
    level: "info",
    stderr: false,
    filePath: logFile,
    bindings: { pipeline: "sft", apiKey: "top-secret-key" },
    sink: (entry) => captured.push(entry),
  });

  const scoped = baseLogger.child({ runId: 42, nested: { authorization: "Bearer xyz", keep: "ok" } });
  scoped.debug("ignored-below-threshold", { step: 1 });
  scoped.info("batch.started", { count: 3, token: "tok-123" });
  scoped.error("batch.failed", { err: new Error("boom") });

  assert.equal(captured.length, 2);
  assert.equal(captured[0]?.level, "info");
  assert.equal(captured[0]?.fields?.pipeline, "sft");
  assert.equal(captured[0]?.fields?.runId, 42);
  assert.equal(captured[0]?.fields?.apiKey, "[REDACTED]");
  assert.equal(captured[0]?.fields?.token, "[REDACTED]");
  assert.deepEqual(captured[0]?.fields?.nested, { authorization: "[REDACTED]", keep: "ok" });
  assert.deepEqual(captured[1]?.fields?.err, { name: "Error", message: "boom" });

  const fileLines = (await readFile(logFile, "utf8")).trim().split("\n");
  assert.equal(fileLines.length, 2);
  const parsedLine = JSON.parse(fileLines[0]!) as Record<string, unknown>;
  assert.equal(parsedLine.msg, "batch.started");
  assert.equal(parsedLine.apiKey, "[REDACTED]");
  assert.equal(parsedLine.runId, 42);

  // readLogConfig defaults to silent when neither LOG_LEVEL nor LOG_FILE is set
  assert.equal(readLogConfig({}).level, "silent");
  assert.equal(readLogConfig({ LOG_FILE: logFile }).level, "info");
  assert.equal(readLogConfig({ LOG_LEVEL: "debug", LOG_FORMAT: "json" }).format, "json");
  assert.equal(noopLogger.child({ a: 1 }), noopLogger);
  assert.deepEqual(redactLogValue({ password: "p", safe: 1 }), { password: "[REDACTED]", safe: 1 });
});

test("readEngineConfig reads global LLM_* defaults cleanly", () => {
  const cfg = readEngineConfig({
    LLM_BASE_URL: "http://127.0.0.1:8080/v1",
    LLM_API_KEY: "test-key",
    LLM_MODEL: "test-model",
    LLM_CONTEXT_WINDOW: "65536",
    LLM_MAX_TOKENS: "1024",
    LLM_THINKING_LEVEL: "medium",
    LLM_TIMEOUT_MS: "15000",
    LLM_MIN_INTERVAL_MS: "100",
    LLM_MAX_CONTINUATIONS: "3",
  });
  assert.equal(cfg.endpoint.modelId, "test-model");
  assert.equal(cfg.endpoint.contextWindow, 65536);
  assert.equal(cfg.endpoint.minIntervalMs, 100);
  assert.equal(cfg.maxTokens, 1024);
  assert.equal(cfg.thinkingLevel, "medium");
  assert.equal(cfg.timeoutMs, 15000);
  assert.equal(cfg.maxContinuations, 3);
});

test("prompt-loader binds pure system prompts and enforces role payload whitelist projection", async () => {
  const sampleSpec = defineRole<{ q: string; secret?: string; skill?: string }, string>({
    id: "sft.sample",
    prompt: { kind: "inline", text: "Base prompt.", label: "base prompt" },
    toPayload: (ctx) => ({ q: ctx.q, ...(ctx.skill ? { skill: ctx.skill } : {}) }),
    parse: (raw) => raw.trim(),
  });

  const bound = bindRolePrompt(sampleSpec, "Base prompt.", [
    { name: "style", status: "ready", body: "Always stay grounded.", sha256: "a".repeat(64) },
  ]);
  assert.equal(bound.id, "sft.sample");
  assert.equal(bound.systemPrompt, "Base prompt.");
  assert.equal(bound.skillSnapshots.length, 1);
  assert.match(bound.promptSha256, /^[a-f0-9]{64}$/);

  // callRole automatically applies toPayload whitelist projection so secret never hits wire
  const capturedPayloads: Array<Record<string, unknown>> = [];
  const mockClient: PiClient = {
    async execute(req) {
      capturedPayloads.push(req.input);
      assert.equal(req.roleId, "sft.sample");
      assert.equal(req.systemPrompt, "Base prompt.");
      return { text: "  ok  ", toolSteps: [], toolAttempts: [], durationMs: 0 };
    },
  };
  const callRes = await callRole(mockClient, bound, {
    q: "hello",
    secret: "must-not-leak",
    skill: "Always stay grounded.",
  });
  assert.deepEqual(capturedPayloads, [{ q: "hello", skill: "Always stay grounded." }]);
  assert.equal(bound.parse(callRes.text, { q: "hello" }), "ok");
});

test("minimalist engine static boundaries: zero sqlite/domain/skill-isolation imports in src/engine", async () => {
  const engineFiles = ["index.ts", "config.ts", "logger.ts", "tool-audit.ts", "pi-runner.ts"];
  for (const file of engineFiles) {
    const content = await readFile(join(PROJECT_ROOT, "src", "engine", file), "utf8");
    assert.equal(content.includes("node:sqlite"), false, `src/engine/${file} must not import node:sqlite`);
    assert.doesNotMatch(content, /\.\.\/(sft|cot|textbook|eval)\//, `src/engine/${file} must not import domain modules`);
    assert.equal(content.includes("EVAL_LLM_"), false, `src/engine/${file} must not hardcode eval env vars`);
    assert.equal(content.includes("skills/eval"), false, `src/engine/${file} must not hardcode skill isolation rules`);
  }
  const configSrc = await readFile(join(PROJECT_ROOT, "src", "engine", "config.ts"), "utf8");
  assert.equal(configSrc.includes("@earendil-works/"), false, "src/engine/config.ts must stay decoupled from Pi SDK");
  const loggerSrc = await readFile(join(PROJECT_ROOT, "src", "engine", "logger.ts"), "utf8");
  assert.equal(loggerSrc.includes("@earendil-works/"), false, "src/engine/logger.ts must stay decoupled from Pi SDK");

  const candidateClientSrc = await readFile(join(PROJECT_ROOT, "src", "eval", "candidate-client.ts"), "utf8");
  assert.equal(candidateClientSrc.includes("../engine/"), false, "candidate-client.ts must stay outside src/engine/");
  assert.equal(candidateClientSrc.includes("@earendil-works/"), false, "candidate-client.ts must not import Pi SDK");
});
