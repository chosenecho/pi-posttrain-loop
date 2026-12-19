import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import fc from "fast-check";
import { createPiClient } from "../src/engine/index.js";
import { createOpenAiDpoSampler } from "../src/dpo/sampler.js";
import { createOpenAiCandidateRunner } from "../src/eval/candidate-client.js";
import { beginRequest, normalizeTokens, usageSummary, withUsage, type RequestUsage } from "../src/shared/usage.js";
import { runWithRetry } from "../src/shared/retry.js";
import { PublicError, publicErrorMessage } from "../src/shared/public-error.js";

test("6f6ccb5: public diagnostics never echo arbitrary provider text, credentials or mutable messages", () => {
  fc.assert(
    fc.property(fc.string(), fc.integer({ min: 100, max: 599 }), (value, status) => {
      const canary = "private_" + value;
      const err = new PublicError("model_request_failed", { httpStatus: status, stopReason: canary });
      err.message = canary;
      for (const e of [err, { message: canary, cause: canary, status }, new Error(canary)]) {
        assert.ok(!publicErrorMessage(e).includes(canary));
      }
    }),
    { seed: 248 },
  );
});

test("meter counts physical calls once, keeps unknown pricing and failure costs distinct", async () => {
  const rows: RequestUsage[] = [];
  const tokens = { input: 10, output: 5, cacheRead: 4, cacheWrite: 1 };
  await withUsage(
    (row) => rows.push(row),
    () =>
      runWithRetry({
        usageRef: [10, 3],
        maxAttempts: 2,
        delayMs: 0,
        run: async (attempt) => {
          const finish = beginRequest("sft.answer", "private-model", 0)!;
          finish(attempt === 1 ? 503 : 200, tokens);
          finish(200, tokens);
          if (attempt === 1) throw new Error("retry");
          beginRequest("sft.answer", "private-model", 1, 2, "tool")!(200, tokens);
        },
      }),
  );
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.deepEqual(row.ref, [10, 3]);
    assert.ok(row.startMs >= 0);
  }
  assert.equal(new Set(rows.map((r) => r.call)).size, 1);
  assert.deepEqual(
    rows.map((r) => r.attempt),
    [1, 2, 2],
  );
  const rates = {
    currency: "SIM",
    version: "fixture",
    perMillion: { [rows[0].modelHash]: { input: 2, output: 8, cacheRead: 1, cacheWrite: 6 } },
  };
  const report = usageSummary(rows, 2, 3600000, rates);
  assert.equal(report.estimatedCost, 210 / 1e6);
  assert.equal(report.costPerAccepted, 105 / 1e6);
  assert.equal(report.acceptedPerHour, 2);
  assert.equal(usageSummary(rows, 0, 1, rates).costPerAccepted, null);
  assert.equal(usageSummary(rows, 2, 1).estimatedCost, null);
  assert.throws(() => usageSummary([...rows, rows[0]], 2, 1, rates), /Duplicate/);
  assert.equal(usageSummary([{ ...rows[0], tokens: undefined }], 1, 1, rates).estimatedCost, null);
  assert.equal(
    normalizeTokens({ prompt_tokens: 1, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 2 } }),
    undefined,
  );
});

test("Pi SSE, Eval and DPO share a private request ledger with separate continuation and cached usage", async (t) => {
  let calls = 0;
  const rows: RequestUsage[] = [];
  const usage = {
    prompt_tokens: 20,
    completion_tokens: 7,
    total_tokens: 27,
    prompt_tokens_details: { cached_tokens: 4 },
    completion_tokens_details: { reasoning_tokens: 2 },
  };
  const server = createServer((req, res) => {
    calls++;
    req.resume();
    if (calls <= 2) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const chunk of [
        {
          choices: [
            { index: 0, delta: { role: "assistant", content: calls === 1 ? "one" : "two" }, finish_reason: null },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: calls === 1 ? "length" : "stop" }] },
        { choices: [], usage },
      ])
        res.write(
          "data: " +
            JSON.stringify({ id: "chunk", object: "chat.completion.chunk", created: 1, model: "fixture", ...chunk }) +
            "\n\n",
        );
      res.end("data: [DONE]\n\n");
    } else if (calls === 5) {
      res.writeHead(401);
      res.end("private-error");
    } else {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ usage, choices: [{ message: { content: "private-result" } }] }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const config = {
    baseUrl: "http://127.0.0.1:" + addr.port + "/v1",
    apiKey: "private-secret",
    modelId: "fixture",
    timeoutMs: 5000,
    temperature: 0,
    maxTokens: 128,
  };
  const messages = [{ role: "user" as const, content: "private-prompt" }];
  await withUsage(
    (row) => rows.push(row),
    async () => {
      const client = createPiClient({
        ...config,
        endpoint: { ...config, contextWindow: 32768 },
        thinkingLevel: "off",
        maxContinuations: 1,
      });
      await client.execute({ roleId: "sft.answer", systemPrompt: "private-system", input: { x: "private-data" } });
      await createOpenAiCandidateRunner(config)({ messages });
      const sampler = createOpenAiDpoSampler(config);
      const sample = () => sampler({ messages, temperature: 0, maxTokens: 128 });
      await sample();
      await assert.rejects(
        sample(),
        (err) => err instanceof Error && /401/.test(err.message) && !err.message.includes("private-error"),
      );
    },
  );
  assert.equal(rows.length, 5);
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["initial", "continuation", "initial", "initial", "initial"],
  );
  for (const r of rows.slice(0, 4)) assert.deepEqual(r.tokens, { input: 16, output: 7, cacheRead: 4, cacheWrite: 0 });
  assert.equal(rows.at(-1)?.status, 401);
  assert.doesNotMatch(JSON.stringify(rows), /private-|127\.0\.0\.1/);
});

test("non-streaming cache aliases agree, including explicit zero versus absent", () => {
  fc.assert(fc.property(fc.integer({min:0,max:100}), cached => {
    const rows: RequestUsage[] = [];
    withUsage(row => rows.push(row), () => {
      for (const extra of [{prompt_tokens_details:{cached_tokens:cached}}, {prompt_cache_hit_tokens:cached}, {cached_tokens:cached}, {}])
        beginRequest("dpo.sample","test",0)!(200,{prompt_tokens:100,completion_tokens:10,...extra});
    });
    for (const row of rows.slice(0,3)) {
      assert.equal(row.cacheReported,true);
      assert.equal(row.tokens?.cacheRead,cached);
      assert.equal(row.tokens?.input,100-cached);
    }
    assert.equal(rows[3].cacheReported,false);
    const summary = usageSummary(rows, 2, 1, {currency:"test",version:"v1",
      perMillion:{[rows[0].modelHash]: {input:1,output:1,cacheRead:1,cacheWrite:1}}}, 1);
    assert.equal(summary.cache.coverage, 0.75);
    assert.equal(summary.cache.hitRate, cached / 100);
    assert.equal(summary.costPerDelivered, null);
  }));
});
