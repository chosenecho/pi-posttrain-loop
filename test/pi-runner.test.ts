import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test, type TestContext } from "node:test";
import { createPiClient, type EngineConfig } from "../src/engine/index.js";
import { createOpenAiCandidateRunner } from "../src/eval/candidate-client.js";
import { createWebSearchAgentTool } from "../src/shared/web-search.js";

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

function config(baseUrl: string, minIntervalMs?: number): EngineConfig {
  return {
    endpoint: {
      baseUrl,
      modelId: "local-fixture",
      apiKey: "fixture-test-key",
      contextWindow: 32768,
      ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
    },
    maxTokens: 128,
    timeoutMs: 5000,
    thinkingLevel: "high",
  };
}

function sendText(response: ServerResponse, text: string): void {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.write(`data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: "local-fixture", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: "local-fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  response.end("data: [DONE]\n\n");
}

test("real Pi Agent calls a local Chat Completions stream and isolates every invocation", async (t) => {
  const requests: { path?: string; auth?: string; body: Record<string, unknown> }[] = [];
  const baseUrl = await localApi(t, (request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      requests.push({ path: request.url, auth: request.headers.authorization, body: JSON.parse(body) as Record<string, unknown> });
      sendText(response, requests.length === 1 ? '{"questions":[]}' : "第二次独立调用");
    });
  });
  const client = createPiClient(config(baseUrl));
  assert.equal((await client.execute({ roleId: "sft.question", systemPrompt: "出题指令", input: { material: "资料A" } })).text, '{"questions":[]}');
  assert.equal((await client.execute({ roleId: "sft.answer", systemPrompt: "回答指令", input: { question: "问题B" } })).text, "第二次独立调用");
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.path, "/v1/chat/completions");
    assert.equal(request.auth, "Bearer fixture-test-key");
    assert.equal(request.body.model, "local-fixture");
    assert.equal(request.body.stream, true);
  }
  const first = JSON.stringify(requests[0].body.messages);
  const second = JSON.stringify(requests[1].body.messages);
  assert.match(first, /资料A/);
  assert.match(second, /回答指令/);
  assert.match(second, /问题B/);
  assert.doesNotMatch(second, /资料A|出题指令/);
});

test("Pi adapter never forwards inputs or credentials through API redirects", async (t) => {
  let calls = 0;
  let redirectedCalls = 0;
  const baseUrl = await localApi(t, (request, response) => {
    calls++;
    if (request.url?.startsWith("/other/")) {
      redirectedCalls++;
      sendText(response, "unexpected forwarded input");
      return;
    }
    response.writeHead(307, { Location: "/other/chat/completions", "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: { message: "private-redirect-fixture" } }));
  });
  await assert.rejects(
    createPiClient(config(baseUrl)).execute({ roleId: "sft.answer", systemPrompt: "fixture", input: { text: "private-input-fixture" } }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes("private-redirect-fixture"));
      return true;
    },
  );
  assert.equal(calls, 1);
  assert.equal(redirectedCalls, 0);
});

test("Pi adapter keeps HTTP status but omits provider bodies and credentials without retrying", async (t) => {
  let calls = 0;
  const baseUrl = await localApi(t, (_request, response) => {
    calls++;
    response.writeHead(503, { "Content-Type": "application/json", "Retry-After": "0" });
    response.end(JSON.stringify({ error: { message: "bad fixture-test-key privacy-user@example.invalid", type: "invalid_request_error", metadata: { raw: "private-provider-detail" } } }));
  });
  await assert.rejects(
    createPiClient(config(baseUrl)).execute({ roleId: "sft.answer", systemPrompt: "x", input: {} }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes("fixture-test-key"));
      assert.match(error.message, /HTTP 503/);
      assert.equal(error.message.includes("privacy-user@example.invalid"), false);
      assert.equal(error.message.includes("private-provider-detail"), false);
      assert.match(error.message, /model_incomplete|model_request_failed/);
      return true;
    },
  );
  assert.equal(calls, 1);
});

function sendTools(response: ServerResponse, calls: Array<{ id: string; name: string; arguments: unknown }>, thought = "batch thought"): void {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const delta = {
    role: "assistant", reasoning_content: thought,
    tool_calls: calls.map((call, index) => ({ index, id: call.id, type: "function", function: {
      name: call.name, arguments: JSON.stringify(call.arguments),
    } })),
  };
  response.write(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
  response.end("data: [DONE]\n\n");
}

test("real parallel Pi batch executes only one search at cap=1 and audits every call by identity", async (t) => {
  let httpCalls = 0;
  let searchCalls = 0;
  const baseUrl = await localApi(t, (_request, response) => {
    if (++httpCalls === 1) sendTools(response, ["a", "b", "c"].map((id) => ({ id, name: "web_search", arguments: { query: id } })));
    else sendText(response, "final answer");
  });
  const client = createPiClient(config(baseUrl));
  const result = await client.execute({
    roleId: "sft.answer",
    systemPrompt: "search",
    input: {},
    maxToolRounds: 3,
    tools: ({ signal, recordCallStep }) => [
      createWebSearchAgentTool(
        async ({ query }) => {
          searchCalls++;
          await new Promise<void>((resolve) => setImmediate(resolve));
          return { query, text: `result ${query}`, isError: false };
        },
        { maxCalls: 1, onCallStep: recordCallStep, signal },
      ),
    ],
  });
  assert.equal(searchCalls, 1);
  assert.equal(httpCalls, 2);
  assert.equal(result.toolSteps.length, 1);
  assert.equal(result.toolSteps[0]?.arguments.query, "a");
  assert.equal(result.toolSteps[0]?.preCallThought, "batch thought");
  assert.deepEqual(result.toolAttempts.map((call) => [call.toolCallId, call.status]), [
    ["a", "succeeded"], ["b", "limit_reached"], ["c", "limit_reached"],
  ]);
});

test("Pi parent cancellation is distinct from deadline and an already cancelled request makes no HTTP call", async (t) => {
  let calls = 0;
  const controller = new AbortController();
  const baseUrl = await localApi(t, (_request, response) => {
    calls++;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.flushHeaders();
    controller.abort();
  });
  const client = createPiClient(config(baseUrl));
  const request = { roleId: "sft.answer", systemPrompt: "x", input: {}, signal: controller.signal };
  await assert.rejects(client.execute(request), /operation_aborted/);
  await assert.rejects(client.execute(request), /operation_aborted/);
  assert.equal(calls, 1);
});

test("Pi clients targeting the same baseUrl share dispatch pacing and prevent simultaneous bursts", async (t) => {
  const arrivals: number[] = [];
  const baseUrl = await localApi(t, (_request, response) => {
    arrivals.push(performance.now());
    sendText(response, "ok");
  });
  const cfg = config(baseUrl, 50);
  const clientA = createPiClient(cfg);
  const clientB = createPiClient(cfg);

  await Promise.all([
    clientA.execute({ roleId: "sft.answer", systemPrompt: "a", input: { n: 1 } }),
    clientB.execute({ roleId: "sft.judge", systemPrompt: "b", input: { n: 2 } }),
    clientA.execute({ roleId: "sft.answer", systemPrompt: "a", input: { n: 3 } }),
    clientB.execute({ roleId: "sft.judge", systemPrompt: "b", input: { n: 4 } }),
  ]);

  assert.equal(arrivals.length, 4);
  for (let i = 1; i < arrivals.length; i++) {
    const gap = arrivals[i]! - arrivals[i - 1]!;
    assert.ok(gap >= 35, `expected shared pacing gap >= 35ms, got ${gap.toFixed(1)}ms`);
  }
});

test("Candidate HTTP runner paces bursts, respects 429 Retry-After cooldown, and aborts while queued", async (t) => {
  const arrivals: number[] = [];
  let reqNo = 0;
  const baseUrl = await localApi(t, (_request, response) => {
    arrivals.push(performance.now());
    reqNo++;
    if (reqNo === 1) {
      response.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0.1" });
      response.end(JSON.stringify({ error: { message: "rate limited" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: `ans-${reqNo}` } }] }));
  });

  const runner = createOpenAiCandidateRunner({
    baseUrl,
    modelId: "local-fixture",
    apiKey: "EMPTY",
    temperature: 0,
    maxTokens: 64,
    timeoutMs: 5000,
    minIntervalMs: 40,
  });

  await assert.rejects(
    runner({ messages: [{ role: "user", content: "first" }] }),
    /HTTP 429/,
  );

  const cancelled = new AbortController();
  const pSecond = runner({ messages: [{ role: "user", content: "second" }] });
  const pCancelled = runner({ messages: [{ role: "user", content: "cancelled" }], signal: cancelled.signal });
  cancelled.abort();

  await assert.rejects(pCancelled, /operation_aborted/);
  const secondAns = await pSecond;
  assert.equal(secondAns, "ans-2");
  assert.equal(arrivals.length, 2);
  const gapAfter429 = arrivals[1]! - arrivals[0]!;
  assert.ok(gapAfter429 >= 80, `expected cooldown >= 80ms after 429 Retry-After=0.1, got ${gapAfter429.toFixed(1)}ms`);
});
