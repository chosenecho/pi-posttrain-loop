import assert from "node:assert/strict";
import test from "node:test";
import { batchSpecHash, restoreBatchPiConfig, snapshotBatchRunnerBehavior } from "../src/eval/batch-spec.js";
import { readPiConfig } from "../src/shared/pi-runner.js";

test("batch runner restoration keeps saved behavior while rotating same-root credentials and timeout", () => {
  const initial = readPiConfig({
    LLM_BASE_URL: "http://example.invalid/v1", LLM_API_KEY: "old-secret", LLM_MODEL: "saved-model",
    LLM_THINKING_LEVEL: "off", LLM_JUDGE_THINKING_LEVEL: "low", LLM_MAX_TOKENS: "300", LLM_CONTEXT_WINDOW: "4096", LLM_TIMEOUT_MS: "1234"
  });
  const behavior = snapshotBatchRunnerBehavior(initial);
  assert.doesNotMatch(JSON.stringify(behavior), /old-secret|1234|apiKey|timeoutMs/);
  const restored = restoreBatchPiConfig(behavior, "grader", {
    LLM_BASE_URL: "http://example.invalid/v1/", LLM_API_KEY: "rotated",
    EVAL_LLM_THINKING_LEVEL: "max", LLM_JUDGE_THINKING_LEVEL: "max", LLM_MAX_TOKENS: "999", LLM_CONTEXT_WINDOW: "8192", EVAL_LLM_TIMEOUT_MS: "2500"
  });
  assert.equal(restored.modelId, "saved-model");
  assert.equal(restored.thinkingLevel, "off");
  assert.deepEqual(restored.roleThinkingLevels, { judge: "low" });
  assert.equal(restored.maxTokens, 300);
  assert.equal(restored.contextWindow, 4096);
  assert.equal(restored.timeoutMs, 2500);
  assert.equal(restored.apiKey, "rotated");
  assert.equal(batchSpecHash({ behavior }), batchSpecHash({ behavior: snapshotBatchRunnerBehavior(restored) }));
  assert.throws(() => restoreBatchPiConfig(behavior, "grader", { EVAL_LLM_BASE_URL: "http://other.invalid/v1", EVAL_LLM_API_KEY: "other" }), /API 根地址已变更/);
});
