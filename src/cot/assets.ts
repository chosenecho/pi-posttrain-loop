import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createPiClient,
  parseOptionalInt,
  parseOptionalThinkingLevel,
  readEngineConfig,
  type EngineConfig,
  type PiClient,
} from "../engine/index.js";
import { resolveApiEndpoint } from "../shared/api-config.js";
import { MAX_REQUEST_MIN_INTERVAL_MS } from "../shared/concurrency.js";
import { DEFAULT_PROMPTS_DIR, DEFAULT_SKILLS_DIR } from "../shared/paths.js";
import { nonEmpty } from "../shared/schema.js";
import { readSkillFile } from "../shared/skill-loader.js";
import type { SkillSnapshot } from "../shared/types.js";
import { normalizeText } from "../shared/utils.js";

export const DEFAULT_COT_PROMPTS_DIR = DEFAULT_PROMPTS_DIR;
export const DEFAULT_COT_WRITER_SKILL = join(DEFAULT_SKILLS_DIR, "cot-writer", "SKILL.md");
export const DEFAULT_COT_JUDGE_SKILL = join(DEFAULT_SKILLS_DIR, "cot-judge", "SKILL.md");

export interface CotAssets {
  readonly promptDir: string;
  /** Pure system prompts from `prompts/cot-*.md` (never mixed with skill text). */
  readonly prompts: {
    readonly writer: string;
    readonly judge?: string;
  };
  /** Skills loaded independently to be passed inside each role's `input.skill`. */
  readonly skills: {
    readonly writer: SkillSnapshot;
    readonly judge?: SkillSnapshot;
  };
}

async function readPromptFile(filePath: string, label: string): Promise<string> {
  const raw = await readFile(filePath, "utf8");
  return nonEmpty(normalizeText(raw), label);
}

export async function loadCotSkill(name: "cot-writer" | "cot-judge", filePath: string): Promise<SkillSnapshot> {
  const absPath = resolve(filePath);
  const loaded = await readSkillFile(absPath, name);
  return {
    name,
    path: absPath,
    status: loaded.status,
    body: loaded.body,
    sha256: loaded.sha256,
  };
}

/** Loads decoupled `prompts` and `skills` for CoT backfill (writer + optional judge). */
export async function loadCotAssets(options: {
  promptsDir?: string;
  writerSkillPath?: string;
  judgeSkillPath?: string;
  useLlmJudge?: boolean;
} = {}): Promise<CotAssets> {
  const promptDir = resolve(options.promptsDir ?? DEFAULT_COT_PROMPTS_DIR);
  const useLlmJudge = options.useLlmJudge ?? true;
  const writerSkillPath = resolve(options.writerSkillPath ?? DEFAULT_COT_WRITER_SKILL);
  const judgeSkillPath = resolve(options.judgeSkillPath ?? DEFAULT_COT_JUDGE_SKILL);

  const [writerPrompt, writerSkill, judgePrompt, judgeSkill] = await Promise.all([
    readPromptFile(join(promptDir, "cot-writer.md"), "cot-writer 系统提示词"),
    loadCotSkill("cot-writer", writerSkillPath),
    useLlmJudge ? readPromptFile(join(promptDir, "cot-judge.md"), "cot-judge 系统提示词") : Promise.resolve(undefined),
    useLlmJudge ? loadCotSkill("cot-judge", judgeSkillPath) : Promise.resolve(undefined),
  ]);

  return {
    promptDir,
    prompts: {
      writer: writerPrompt,
      ...(judgePrompt !== undefined ? { judge: judgePrompt } : {}),
    },
    skills: {
      writer: writerSkill,
      ...(judgeSkill !== undefined ? { judge: judgeSkill } : {}),
    },
  };
}

/**
 * Reads independent `COT_*` and `COT_JUDGE_*` engine configs with automatic fallback
 * to the standard `LLM_*` variables in `.env`.
 */
export function readCotEngineConfigs(env: NodeJS.ProcessEnv = process.env): {
  writer: EngineConfig;
  judge: EngineConfig;
} {
  const writerEndpoint = resolveApiEndpoint({
    baseUrl: env.COT_BASE_URL?.trim() || env.LLM_BASE_URL,
    apiKey: env.COT_API_KEY,
    fallbacks: [{ baseUrl: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY }],
    baseUrlLabel: "COT_BASE_URL / LLM_BASE_URL",
    apiKeyLabel: "COT_API_KEY",
  });
  const baseEnv: NodeJS.ProcessEnv = {
    ...env,
    LLM_BASE_URL: writerEndpoint.baseUrl,
    LLM_MODEL: env.COT_MODEL?.trim() || env.LLM_MODEL,
    LLM_API_KEY: writerEndpoint.apiKey,
  };
  const writerBase = readEngineConfig(baseEnv);
  const writerThinking = parseOptionalThinkingLevel(env.COT_THINKING_LEVEL, "COT_THINKING_LEVEL")
    ?? writerBase.thinkingLevel;
  const writerMinIntervalMs = parseOptionalInt(
    env.COT_MIN_INTERVAL_MS,
    "COT_MIN_INTERVAL_MS",
    0,
    MAX_REQUEST_MIN_INTERVAL_MS,
  ) ?? writerBase.endpoint.minIntervalMs;

  const writer: EngineConfig = {
    endpoint: {
      ...writerBase.endpoint,
      minIntervalMs: writerMinIntervalMs,
    },
    maxTokens: parseOptionalInt(env.COT_MAX_TOKENS, "COT_MAX_TOKENS", 128, writerBase.endpoint.contextWindow - 1)
      ?? writerBase.maxTokens,
    timeoutMs: parseOptionalInt(env.COT_TIMEOUT_MS, "COT_TIMEOUT_MS", 1000, 3_600_000)
      ?? writerBase.timeoutMs,
    thinkingLevel: writerThinking,
  };

  const judgeEndpoint = resolveApiEndpoint({
    baseUrl: env.COT_JUDGE_BASE_URL?.trim() || env.LLM_BASE_URL?.trim() || writerEndpoint.baseUrl,
    apiKey: env.COT_JUDGE_API_KEY,
    fallbacks: [
      { baseUrl: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY },
      writerEndpoint,
    ],
    baseUrlLabel: "COT_JUDGE_BASE_URL / LLM_BASE_URL / COT_BASE_URL",
    apiKeyLabel: "COT_JUDGE_API_KEY",
  });
  const judgeEnv: NodeJS.ProcessEnv = {
    ...env,
    LLM_BASE_URL: judgeEndpoint.baseUrl,
    LLM_MODEL: env.COT_JUDGE_MODEL?.trim() || env.LLM_MODEL || env.COT_MODEL,
    LLM_API_KEY: judgeEndpoint.apiKey,
  };
  const judgeBase = readEngineConfig(judgeEnv);
  const judgeThinking = parseOptionalThinkingLevel(env.COT_JUDGE_THINKING_LEVEL, "COT_JUDGE_THINKING_LEVEL")
    ?? judgeBase.thinkingLevel;
  const judgeMinIntervalMs = parseOptionalInt(
    env.COT_JUDGE_MIN_INTERVAL_MS,
    "COT_JUDGE_MIN_INTERVAL_MS",
    0,
    MAX_REQUEST_MIN_INTERVAL_MS,
  ) ?? judgeBase.endpoint.minIntervalMs;

  const judge: EngineConfig = {
    endpoint: {
      ...judgeBase.endpoint,
      minIntervalMs: judgeMinIntervalMs,
    },
    maxTokens: judgeBase.maxTokens,
    timeoutMs: judgeBase.timeoutMs,
    thinkingLevel: judgeThinking,
  };

  return { writer, judge };
}

/** Creates a domain PiClient that dispatches `cot.judge` calls with judge model/endpoint parameters. */
export function createCotClient(configs: { writer: EngineConfig; judge: EngineConfig }): PiClient {
  const writerClient = createPiClient(configs.writer);
  const judgeClient = createPiClient(configs.judge);
  return {
    execute(request) {
      return request.roleId === "cot.judge"
        ? judgeClient.execute(request)
        : writerClient.execute(request);
    },
  };
}
