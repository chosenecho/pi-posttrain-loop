import { createHash } from "node:crypto";
import {
  readEngineConfig,
  type EngineConfig,
  type ThinkingLevel,
} from "../engine/index.js";
import { resolveApiEndpoint } from "../shared/api-config.js";

/** Persist only effective behavior. Credentials and transport timeouts stay operational. */
export interface BatchRunnerBehavior {
  endpoint: string;
  modelId: string;
  maxTokens: number;
  contextWindow: number;
  thinkingLevel: ThinkingLevel;
}

/** Evaluation roles (`EVAL_LLM_*`) may inherit credentials only for the same API root. */
export function readEvalEngineConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const endpoint = resolveApiEndpoint({
    baseUrl: env.EVAL_LLM_BASE_URL ?? env.LLM_BASE_URL,
    apiKey: env.EVAL_LLM_API_KEY,
    fallbacks: [{ baseUrl: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY }],
    baseUrlLabel: "EVAL_LLM_BASE_URL / LLM_BASE_URL",
    apiKeyLabel: "EVAL_LLM_API_KEY",
  });
  return readEngineConfig({
    ...env,
    LLM_BASE_URL: endpoint.baseUrl,
    LLM_API_KEY: endpoint.apiKey,
    LLM_MODEL: env.EVAL_LLM_MODEL ?? env.LLM_MODEL,
    LLM_TIMEOUT_MS: env.EVAL_LLM_TIMEOUT_MS ?? env.LLM_TIMEOUT_MS,
    LLM_MIN_INTERVAL_MS: env.EVAL_LLM_MIN_INTERVAL_MS ?? env.LLM_MIN_INTERVAL_MS,
    LLM_THINKING_LEVEL: env.EVAL_LLM_THINKING_LEVEL ?? env.LLM_THINKING_LEVEL,
  });
}

export function snapshotBatchRunnerBehavior(config: EngineConfig): BatchRunnerBehavior {
  return {
    endpoint: config.endpoint.baseUrl,
    modelId: config.endpoint.modelId,
    maxTokens: config.maxTokens,
    contextWindow: config.endpoint.contextWindow,
    thinkingLevel: config.thinkingLevel,
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, v]) => [key, canonical(v)]),
    );
  }
  return value;
}

export function batchSpecHash(spec: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(canonical(spec))).digest("hex");
}

/** Restore behavior first; current credentials may only follow the same API root. */
export function restoreBatchEngineConfig(
  behavior: BatchRunnerBehavior,
  kind: "bare" | "grader",
  environment: NodeJS.ProcessEnv = process.env,
): EngineConfig {
  const endpoint = resolveApiEndpoint({
    baseUrl: behavior.endpoint,
    fallbacks: [
      ...(kind === "grader"
        ? [{ baseUrl: environment.EVAL_LLM_BASE_URL ?? environment.LLM_BASE_URL, apiKey: environment.EVAL_LLM_API_KEY }]
        : []),
      { baseUrl: environment.LLM_BASE_URL, apiKey: environment.LLM_API_KEY },
    ],
    baseUrlLabel: "批次模型 API 地址",
    apiKeyLabel: kind === "grader" ? "EVAL_LLM_API_KEY" : "LLM_API_KEY",
  });
  return readEngineConfig({
    LLM_BASE_URL: endpoint.baseUrl,
    LLM_API_KEY: endpoint.apiKey,
    LLM_MODEL: behavior.modelId,
    LLM_CONTEXT_WINDOW: String(behavior.contextWindow),
    LLM_MAX_TOKENS: String(behavior.maxTokens),
    LLM_THINKING_LEVEL: behavior.thinkingLevel,
    LLM_TIMEOUT_MS: kind === "grader"
      ? environment.EVAL_LLM_TIMEOUT_MS ?? environment.LLM_TIMEOUT_MS
      : environment.LLM_TIMEOUT_MS,
    LLM_MIN_INTERVAL_MS: kind === "grader"
      ? environment.EVAL_LLM_MIN_INTERVAL_MS ?? environment.LLM_MIN_INTERVAL_MS
      : environment.LLM_MIN_INTERVAL_MS,
  });
}
