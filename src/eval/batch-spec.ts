import { createHash } from "node:crypto";
import { resolveApiEndpoint } from "../shared/api-config.js";
import { readPiConfig, type PiConfig, type ThinkingLevel } from "../shared/pi-runner.js";
import type { DialogueRole } from "../shared/types.js";

/** Persist only effective behavior. Credentials and transport timeouts stay operational. */
export interface BatchRunnerBehavior {
  endpoint: string;
  modelId: string;
  maxTokens: number;
  contextWindow: number;
  thinkingLevel: ThinkingLevel;
  roleThinkingLevels: Partial<Record<DialogueRole, ThinkingLevel>>;
}

export function snapshotBatchRunnerBehavior(config: PiConfig): BatchRunnerBehavior {
  return {
    endpoint: config.baseUrl, modelId: config.modelId, maxTokens: config.maxTokens,
    contextWindow: config.contextWindow, thinkingLevel: config.thinkingLevel ?? "high",
    roleThinkingLevels: { ...config.roleThinkingLevels }
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => [key, canonical(v)]));
  }
  return value;
}

export function batchSpecHash(spec: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(canonical(spec))).digest("hex");
}

/** Restore behavior first; current credentials may only follow the same API root. */
export function restoreBatchPiConfig(
  behavior: BatchRunnerBehavior,
  kind: "bare" | "grader",
  environment: NodeJS.ProcessEnv = process.env,
): PiConfig {
  const endpoint = resolveApiEndpoint({
    baseUrl: behavior.endpoint,
    fallbacks: [
      ...(kind === "grader" ? [{ baseUrl: environment.EVAL_LLM_BASE_URL ?? environment.LLM_BASE_URL, apiKey: environment.EVAL_LLM_API_KEY }] : []),
      { baseUrl: environment.LLM_BASE_URL, apiKey: environment.LLM_API_KEY },
    ],
    baseUrlLabel: "批次模型 API 地址", apiKeyLabel: kind === "grader" ? "EVAL_LLM_API_KEY" : "LLM_API_KEY",
  });
  return readPiConfig({
    LLM_BASE_URL: endpoint.baseUrl, LLM_API_KEY: endpoint.apiKey, LLM_MODEL: behavior.modelId,
    LLM_CONTEXT_WINDOW: String(behavior.contextWindow), LLM_MAX_TOKENS: String(behavior.maxTokens),
    LLM_THINKING_LEVEL: behavior.thinkingLevel,
    LLM_QUESTION_THINKING_LEVEL: behavior.roleThinkingLevels.question,
    LLM_ANSWER_THINKING_LEVEL: behavior.roleThinkingLevels.answer,
    LLM_JUDGE_THINKING_LEVEL: behavior.roleThinkingLevels.judge,
    LLM_FOLLOWUP_THINKING_LEVEL: behavior.roleThinkingLevels.followup,
    LLM_TIMEOUT_MS: kind === "grader" ? environment.EVAL_LLM_TIMEOUT_MS ?? environment.LLM_TIMEOUT_MS : environment.LLM_TIMEOUT_MS,
    LLM_MIN_INTERVAL_MS: kind === "grader"
      ? environment.EVAL_LLM_MIN_INTERVAL_MS ?? environment.LLM_MIN_INTERVAL_MS
      : environment.LLM_MIN_INTERVAL_MS,
  });
}
