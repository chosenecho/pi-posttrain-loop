import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test, type TestContext } from "node:test";
import { createPiRunner, readEvalPiConfig, sanitizePiConfig } from "../src/shared/pi-runner.js";

const mainEnv = {
  LLM_BASE_URL: "http://127.0.0.1:3425/v1",
  LLM_API_KEY: "fixture-key",
  LLM_MODEL: "global-fixture",
};

test("evaluation timeout and thinking override global settings and retain role overrides", () => {
  const config = readEvalPiConfig({
    ...mainEnv,
    LLM_TIMEOUT_MS: "9000",
    LLM_THINKING_LEVEL: "high",
    LLM_JUDGE_THINKING_LEVEL: "low",
    EVAL_LLM_TIMEOUT_MS: "1234",
    EVAL_LLM_THINKING_LEVEL: "off",
  });
  assert.equal(config.timeoutMs, 1234);
  assert.equal(config.thinkingLevel, "off");
  assert.deepEqual(config.roleThinkingLevels, { judge: "low" });
});

test("evaluation settings fall back to global values and then existing defaults", () => {
  const inherited = readEvalPiConfig({ ...mainEnv, LLM_TIMEOUT_MS: "5678", LLM_THINKING_LEVEL: "medium" });
  assert.equal(inherited.timeoutMs, 5678);
  assert.equal(inherited.thinkingLevel, "medium");
  const defaults = readEvalPiConfig(mainEnv);
  assert.equal(defaults.timeoutMs, 90000);
  assert.equal(defaults.thinkingLevel, "high");
});

test("invalid evaluation timeout and thinking settings fail before a runner is created", () => {
  for (const value of ["", " ", "1.5", "abc", "0", "-1", "3600001"]) {
    assert.throws(() => readEvalPiConfig({ ...mainEnv, EVAL_LLM_TIMEOUT_MS: value }), /LLM_TIMEOUT_MS/);
  }
  for (const value of ["", " ", "extreme", "HIGH"]) {
    assert.throws(() => readEvalPiConfig({ ...mainEnv, EVAL_LLM_THINKING_LEVEL: value }), /LLM_THINKING_LEVEL/);
  }
  assert.equal(readEvalPiConfig({ ...mainEnv, EVAL_LLM_TIMEOUT_MS: "1" }).timeoutMs, 1);
  assert.equal(readEvalPiConfig({ ...mainEnv, EVAL_LLM_TIMEOUT_MS: "3600000" }).timeoutMs, 3600000);
});

test("explicit empty evaluation model and API root fail instead of inheriting", () => {
  for (const name of ["EVAL_LLM_MODEL", "EVAL_LLM_BASE_URL"]) {
    for (const value of ["", "   "]) {
      assert.throws(() => readEvalPiConfig({ ...mainEnv, [name]: value }), /非空/);
    }
  }
});

async function localApi(t: TestContext, handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected TCP server address");
  return `http://127.0.0.1:${address.port}/v1`;
}

function sendText(response: ServerResponse): void {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.write(`data: ${JSON.stringify({ id: "eval-config", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ id: "eval-config", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  response.end("data: [DONE]\n\n");
}

test("evaluation off reaches HTTP while the global judge thinking override still wins", async (t) => {
  const requests: Array<{ path?: string; auth?: string; body: Record<string, unknown> }> = [];
  const baseUrl = await localApi(t, (request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      requests.push({ path: request.url, auth: request.headers.authorization, body: JSON.parse(body) as Record<string, unknown> });
      sendText(response);
    });
  });
  const config = readEvalPiConfig({
    ...mainEnv,
    EVAL_LLM_BASE_URL: baseUrl,
    EVAL_LLM_API_KEY: "eval-fixture-key",
    EVAL_LLM_MODEL: "evaluation-model",
    LLM_THINKING_LEVEL: "high",
    LLM_JUDGE_THINKING_LEVEL: "low",
    EVAL_LLM_THINKING_LEVEL: "off",
    EVAL_LLM_TIMEOUT_MS: "1234",
  });
  assert.equal(sanitizePiConfig(config).timeoutMs, 1234);
  assert.equal(sanitizePiConfig(config).thinkingLevel, "off");
  assert.equal(Object.hasOwn(sanitizePiConfig(config), "apiKey"), false);
  const run = createPiRunner(config);
  assert.equal(await run({ role: "question", systemPrompt: "fixture", input: {} }), "ok");
  assert.equal(await run({ role: "judge", systemPrompt: "fixture", input: {} }), "ok");
  assert.equal(requests.length, 2);
  assert.equal(Object.hasOwn(requests[0].body, "reasoning_effort"), false);
  assert.equal(requests[1].body.reasoning_effort, "low");
  for (const request of requests) {
    assert.equal(request.path, "/v1/chat/completions");
    assert.equal(request.auth, "Bearer eval-fixture-key");
    assert.equal(request.body.model, "evaluation-model");
  }
});

test("evaluation timeout cancels an actual stalled HTTP request at its dedicated deadline", async (t) => {
  let requests = 0;
  const baseUrl = await localApi(t, (request) => {
    requests++;
    request.resume();
  });
  const config = readEvalPiConfig({
    ...mainEnv,
    LLM_BASE_URL: baseUrl,
    LLM_TIMEOUT_MS: "9000",
    EVAL_LLM_TIMEOUT_MS: "1234",
    EVAL_LLM_THINKING_LEVEL: "off",
  });
  const start = performance.now();
  await assert.rejects(createPiRunner(config)({ role: "question", systemPrompt: "fixture", input: {} }), { code: "model_timeout" });
  const elapsed = performance.now() - start;
  assert.equal(requests, 1);
  assert.ok(elapsed >= 1000 && elapsed < 6000, `Expected dedicated 1234ms timeout, got ${elapsed}ms`);
});
