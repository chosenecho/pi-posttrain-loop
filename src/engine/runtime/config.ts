import { normalizeApiBaseUrl } from "../../shared/api-config.js";
import { DEFAULT_REQUEST_MIN_INTERVAL_MS, MAX_REQUEST_MIN_INTERVAL_MS } from "../../shared/concurrency.js";
import { nonEmpty } from "../../shared/schema.js";
import type { ExecutionResolveContext } from "../loop/types.js";
import { THINKING_LEVELS, type EndpointConfig, type ExecutionProfile, type ThinkingLevel } from "./types.js";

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

/**
 * Parses generic per-role thinking level overrides from `roleId=level,roleId2=level2`.
 * Example: `LLM_ROLE_THINKING_LEVELS=synth.answer=high,synth.judge=low,stem.plan=high`
 */
export function parseRoleThinkingLevels(
  raw: string | undefined,
  label = "LLM_ROLE_THINKING_LEVELS",
): Record<string, ThinkingLevel> {
  const trimmed = raw?.trim();
  if (!trimmed) return {};
  const result: Record<string, ThinkingLevel> = {};
  for (const segment of trimmed.split(",")) {
    const entry = segment.trim();
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq <= 0 || eq === entry.length - 1) {
      throw new Error(`${label} 格式无效，期望 roleId=level，实际收到：${entry}`);
    }
    const roleId = entry.slice(0, eq).trim();
    const levelRaw = entry.slice(eq + 1).trim();
    if (!roleId) {
      throw new Error(`${label} 包含空角色名：${entry}`);
    }
    result[roleId] = parseThinkingLevel(levelRaw, `${label}[${roleId}]`);
  }
  return result;
}

export function formatRoleThinkingLevels(levels: Readonly<Record<string, ThinkingLevel>> | undefined): string | undefined {
  if (!levels) return undefined;
  const entries = Object.entries(levels)
    .filter((entry): entry is [string, ThinkingLevel] => entry[1] !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return undefined;
  return entries.map(([roleId, level]) => `${roleId}=${level}`).join(",");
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

export interface DefaultExecutionConfig {
  readonly endpoint: EndpointConfig;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  readonly thinkingLevel: ThinkingLevel;
  readonly roleThinkingLevels?: Readonly<Record<string, ThinkingLevel>>;
}

export function readDefaultExecutionConfig(env: NodeJS.ProcessEnv = process.env): DefaultExecutionConfig {
  const apiKey = nonEmpty(env.LLM_API_KEY, "环境变量 LLM_API_KEY");
  if (apiKey === "replace-with-your-key") throw new Error("请在 .env 中填写自己的 LLM_API_KEY");
  const modelId = nonEmpty(env.LLM_MODEL, "环境变量 LLM_MODEL");
  const baseUrl = normalizeApiBaseUrl(env.LLM_BASE_URL, "环境变量 LLM_BASE_URL");
  const contextWindow = envInteger(env, "LLM_CONTEXT_WINDOW", 1048576, 1024, 10_000_000);
  const maxTokens = envInteger(env, "LLM_MAX_TOKENS", 2048, 1, contextWindow - 1);
  const thinkingLevel = parseThinkingLevel(env.LLM_THINKING_LEVEL ?? "high", "LLM_THINKING_LEVEL");
  const roleThinkingLevels = parseRoleThinkingLevels(env.LLM_ROLE_THINKING_LEVELS, "LLM_ROLE_THINKING_LEVELS");
  return {
    endpoint: {
      baseUrl,
      modelId,
      apiKey,
      contextWindow,
      minIntervalMs: envInteger(env, "LLM_MIN_INTERVAL_MS", DEFAULT_REQUEST_MIN_INTERVAL_MS, 0, MAX_REQUEST_MIN_INTERVAL_MS),
    },
    maxTokens,
    timeoutMs: envInteger(env, "LLM_TIMEOUT_MS", 90000, 1, 3_600_000),
    thinkingLevel,
    ...(Object.keys(roleThinkingLevels).length > 0 ? { roleThinkingLevels } : {}),
  };
}

export function createExecutionResolver(options: {
  defaultProfile: ExecutionProfile;
  roleThinkingLevels?: Readonly<Record<string, ThinkingLevel>>;
  roleProfiles?: Readonly<Record<string, Partial<ExecutionProfile>>>;
}): (ctx: ExecutionResolveContext) => ExecutionProfile {
  return (ctx) => {
    const override = options.roleProfiles?.[ctx.roleId];
    const roleThinking = options.roleThinkingLevels?.[ctx.roleId] ?? override?.thinkingLevel;
    return {
      ...options.defaultProfile,
      ...override,
      endpoint: override?.endpoint ?? options.defaultProfile.endpoint,
      thinkingLevel: roleThinking ?? options.defaultProfile.thinkingLevel,
    };
  };
}
