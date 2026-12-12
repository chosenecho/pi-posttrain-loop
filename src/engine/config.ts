import { normalizeApiBaseUrl } from "../shared/api-config.js";
import { DEFAULT_REQUEST_MIN_INTERVAL_MS, MAX_REQUEST_MIN_INTERVAL_MS } from "../shared/concurrency.js";
import { nonEmpty } from "../shared/schema.js";

export type ThinkingLevel = "off" | "low" | "medium" | "high" | "max";

export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "low", "medium", "high", "max"];
export const DEFAULT_MAX_CONTINUATIONS = 2;
export const MAX_CONTINUATIONS_LIMIT = 10;

/** Global default upstream endpoint credentials and transport pacing. */
export interface EndpointConfig {
  readonly baseUrl: string;
  readonly modelId: string;
  readonly apiKey: string;
  readonly contextWindow: number;
  /** Minimum interval in ms between consecutive outgoing requests to the same baseUrl (0 disables pacing). */
  readonly minIntervalMs?: number;
}

/**
 * Global engine defaults read from environment variables.
 *
 * Per-call model, thinking level, token budget, and timeout overrides belong on
 * each Pi invocation (`PiRequest` / `PiModelOptions`), not in a global role routing table.
 */
export interface EngineConfig {
  readonly endpoint: EndpointConfig;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  readonly thinkingLevel: ThinkingLevel;
  /** Max automatic continuation turns when upstream stops with `stopReason === "length"` (0 disables). */
  readonly maxContinuations?: number;
}

export interface SanitizedEndpointConfig {
  readonly baseUrl: string;
  readonly modelId: string;
  readonly contextWindow: number;
  readonly minIntervalMs?: number;
}

export interface SanitizedEngineConfig {
  readonly endpoint: SanitizedEndpointConfig;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  readonly thinkingLevel: ThinkingLevel;
  readonly maxContinuations?: number;
}

export function parseThinkingLevel(raw: string, label: string): ThinkingLevel {
  const trimmed = raw.trim();
  if (!THINKING_LEVELS.includes(trimmed as ThinkingLevel)) {
    throw new Error(`${label} 必须是 off、low、medium、high 或 max`);
  }
  return trimmed as ThinkingLevel;
}

export function parseOptionalThinkingLevel(raw: string | undefined, label: string): ThinkingLevel | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return parseThinkingLevel(trimmed, label);
}

export function envInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} 必须是 ${min}–${max} 的整数`);
  }
  return value;
}

export function parseOptionalInt(
  raw: string | undefined,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} 必须是 ${min}–${max} 的整数`);
  }
  return value;
}

/** Reads global default LLM settings from environment variables (`LLM_*`). */
export function readEngineConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const apiKey = nonEmpty(env.LLM_API_KEY, "环境变量 LLM_API_KEY");
  if (apiKey === "replace-with-your-key") throw new Error("请在 .env 中填写自己的 LLM_API_KEY");
  const modelId = nonEmpty(env.LLM_MODEL, "环境变量 LLM_MODEL");
  const baseUrl = normalizeApiBaseUrl(env.LLM_BASE_URL, "环境变量 LLM_BASE_URL");
  const contextWindow = envInteger(env, "LLM_CONTEXT_WINDOW", 1048576, 1024, 10_000_000);
  const maxTokens = envInteger(env, "LLM_MAX_TOKENS", 2048, 1, contextWindow - 1);
  const thinkingLevel = parseThinkingLevel(env.LLM_THINKING_LEVEL ?? "high", "LLM_THINKING_LEVEL");
  return {
    endpoint: {
      baseUrl,
      modelId,
      apiKey,
      contextWindow,
      minIntervalMs: envInteger(
        env,
        "LLM_MIN_INTERVAL_MS",
        DEFAULT_REQUEST_MIN_INTERVAL_MS,
        0,
        MAX_REQUEST_MIN_INTERVAL_MS,
      ),
    },
    maxTokens,
    timeoutMs: envInteger(env, "LLM_TIMEOUT_MS", 90000, 1, 3_600_000),
    thinkingLevel,
    maxContinuations: envInteger(
      env,
      "LLM_MAX_CONTINUATIONS",
      DEFAULT_MAX_CONTINUATIONS,
      0,
      MAX_CONTINUATIONS_LIMIT,
    ),
  };
}

/** Strips secrets (`apiKey`) before persisting or logging engine defaults. */
export function sanitizeEngineConfig(config: EngineConfig): SanitizedEngineConfig {
  const { apiKey: _apiKey, ...endpoint } = config.endpoint;
  return {
    endpoint,
    maxTokens: config.maxTokens,
    timeoutMs: config.timeoutMs,
    thinkingLevel: config.thinkingLevel,
    ...(config.maxContinuations !== undefined ? { maxContinuations: config.maxContinuations } : {}),
  };
}
