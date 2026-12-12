import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test, type TestContext } from "node:test";
import { appendContinuationText, createPiClient, type EngineConfig } from "../src/engine/index.js";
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

function sendChunk(
  response: ServerResponse,
  options: { text?: string; reasoning?: string; finishReason: "stop" | "length" },
): void {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  if (options.reasoning) {
    response.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-cont",
        object: "chat.completion.chunk",
        created: 1,
        model: "local-fixture",
        choices: [{ index: 0, delta: { role: "assistant", reasoning_content: options.reasoning }, finish_reason: null }],
      })}\n\n`,
    );
  }
  if (options.text !== undefined) {
    response.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-cont",
        object: "chat.completion.chunk",
        created: 1,
        model: "local-fixture",
        choices: [{ index: 0, delta: { role: "assistant", content: options.text }, finish_reason: null }],
      })}\n\n`,
    );
  }
  response.write(
    `data: ${JSON.stringify({
      id: "chatcmpl-cont",
      object: "chat.completion.chunk",
      created: 1,
      model: "local-fixture",
      choices: [{ index: 0, delta: {}, finish_reason: options.finishReason }],
    })}\n\n`,
  );
  response.end("data: [DONE]\n\n");
}

test("appendContinuationText trims repeated boundary overlap (>=4 chars) without stripping short coincidences", () => {
  assert.equal(appendContinuationText("第一段结论", "第二段补充"), "第一段结论第二段补充");
  assert.equal(
    appendContinuationText("所以核心矛盾在于结构约束", "在于结构约束，而不是个人努力。"),
    "所以核心矛盾在于结构约束，而不是个人努力。",
  );
  // Short 1–3 char overlap is preserved so legitimate repeated words/punctuation aren't eaten.
  assert.equal(appendContinuationText("是的。", "。继续"), "是的。。继续");
});

test("Pi client auto-continues on finish_reason=length for both partial text and thinking-only truncation, preserving high thinkingLevel", async (t) => {
  const seenBodies: Array<Record<string, unknown>> = [];
  let scenario: "partial-text" | "thinking-only" | "exhaust" = "partial-text";
  let turn = 0;

  const baseUrl = await localApi(t, (request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { raw += chunk; });
    request.on("end", () => {
      seenBodies.push(JSON.parse(raw) as Record<string, unknown>);
      turn++;
      if (scenario === "partial-text") {
        if (turn === 1) {
          sendChunk(response, { reasoning: "think-1", text: "前半段核心机制在于结构约束", finishReason: "length" });
        } else {
          sendChunk(response, { reasoning: "think-2", text: "在于结构约束，后半段补全收尾。", finishReason: "stop" });
        }
        return;
      }
      if (scenario === "thinking-only") {
        if (turn === 1) {
          sendChunk(response, { reasoning: "very long reasoning hitting 16k cap", finishReason: "length" });
        } else {
          sendChunk(response, { reasoning: "final concise reasoning", text: "思考截断后续跑拿到的完整回答。", finishReason: "stop" });
        }
        return;
      }
      sendChunk(response, { text: `part-${turn}`, finishReason: "length" });
    });
  });

  const client = createPiClient(config(baseUrl, 0));

  // 1) Partial text truncation -> splices with overlap dedup and keeps thinkingLevel=high
  const res1 = await client.execute({
    roleId: "sft.answer",
    systemPrompt: "回答指令",
    input: { question: "问题" },
  });
  assert.equal(turn, 2);
  assert.equal(res1.text, "前半段核心机制在于结构约束，后半段补全收尾。");
  assert.equal(res1.reasoningText, "think-1\n\nthink-2");
  assert.equal(seenBodies[0]?.reasoning_effort, "high");
  assert.equal(seenBodies[1]?.reasoning_effort, "high");

  // 2) Thinking-only truncation (0 visible text on turn 1) -> auto-continues in same session
  scenario = "thinking-only";
  turn = 0;
  const res2 = await client.execute({
    roleId: "sft.answer",
    systemPrompt: "回答指令",
    input: { question: "深水问题" },
  });
  assert.equal(turn, 2);
  assert.equal(res2.text, "思考截断后续跑拿到的完整回答。");
  assert.equal(res2.reasoningText, "very long reasoning hitting 16k cap\n\nfinal concise reasoning");

  // 3) Exhausting maxContinuations fails cleanly with model_incomplete
  scenario = "exhaust";
  turn = 0;
  await assert.rejects(
    client.execute({
      roleId: "sft.answer",
      systemPrompt: "回答指令",
      input: { question: "无限长" },
      maxContinuations: 1,
    }),
    /model_incomplete/,
  );
  assert.equal(turn, 2);

  // 4) maxContinuations=0 disables continuation immediately
  turn = 0;
  await assert.rejects(
    client.execute({
      roleId: "sft.answer",
      systemPrompt: "回答指令",
      input: { question: "禁用续写" },
      maxContinuations: 0,
    }),
    /model_incomplete/,
  );
  assert.equal(turn, 1);
});
