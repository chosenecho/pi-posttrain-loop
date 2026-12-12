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
import { DEFAULT_DPO_PROMPTS_DIR, DEFAULT_DPO_SKILLS_DIR } from "../shared/paths.js";
import { nonEmpty } from "../shared/schema.js";
import { readSkillFile } from "../shared/skill-loader.js";
import type { SkillSnapshot } from "../shared/types.js";
import { normalizeText } from "../shared/utils.js";

export const DEFAULT_DPO_SCREEN_SKILL = join(DEFAULT_DPO_SKILLS_DIR, "screen", "SKILL.md");
export const DEFAULT_DPO_PAIRWISE_SKILL = join(DEFAULT_DPO_SKILLS_DIR, "pairwise", "SKILL.md");

export interface DpoJudgeAssets {
  readonly promptDir: string;
  readonly prompts: {
    readonly screen: string;
    readonly pairwise: string;
  };
  readonly skills: {
    readonly screen: SkillSnapshot;
    readonly pairwise: SkillSnapshot;
  };
}

async function readPromptFile(filePath: string, label: string): Promise<string> {
  const raw = await readFile(filePath, "utf8");
  return nonEmpty(normalizeText(raw), label);
}

export async function loadDpoSkill(name: string, filePath: string): Promise<SkillSnapshot> {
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

export async function loadDpoJudgeAssets(options: {
  promptsDir?: string;
  skillsDir?: string;
  screenSkillPath?: string;
  pairwiseSkillPath?: string;
} = {}): Promise<DpoJudgeAssets> {
  const promptDir = resolve(options.promptsDir ?? DEFAULT_DPO_PROMPTS_DIR);
  const screenSkillPath = resolve(
    options.screenSkillPath ??
      (options.skillsDir ? join(options.skillsDir, "screen", "SKILL.md") : DEFAULT_DPO_SCREEN_SKILL),
  );
  const pairwiseSkillPath = resolve(
    options.pairwiseSkillPath ??
      (options.skillsDir ? join(options.skillsDir, "pairwise", "SKILL.md") : DEFAULT_DPO_PAIRWISE_SKILL),
  );

  const [screenPrompt, pairwisePrompt, screenSkill, pairwiseSkill] = await Promise.all([
    readPromptFile(join(promptDir, "screen.md"), "dpo.screen 系统提示词"),
    readPromptFile(join(promptDir, "pairwise.md"), "dpo.pairwise 系统提示词"),
    loadDpoSkill("dpo-screen", screenSkillPath),
    loadDpoSkill("dpo-pairwise", pairwiseSkillPath),
  ]);

  return {
    promptDir,
    prompts: {
      screen: screenPrompt,
      pairwise: pairwisePrompt,
    },
    skills: {
      screen: screenSkill,
      pairwise: pairwiseSkill,
    },
  };
}

export function createDpoJudgeClient(options: {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  thinkingLevel?: string;
  maxTokens?: number;
  timeoutMs?: number;
  minIntervalMs?: number;
  env?: NodeJS.ProcessEnv;
} = {}): { client: PiClient; modelId: string; config: EngineConfig } {
  const env = options.env ?? process.env;
  const endpoint = resolveApiEndpoint({
    baseUrl: options.baseUrl ?? env.DPO_JUDGE_BASE_URL ?? env.LLM_BASE_URL,
    apiKey: options.apiKey ?? env.DPO_JUDGE_API_KEY,
    fallbacks: [
      { baseUrl: env.DPO_JUDGE_BASE_URL ?? env.LLM_BASE_URL, apiKey: env.DPO_JUDGE_API_KEY },
      { baseUrl: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY },
    ],
    baseUrlLabel: "DPO 裁判 API 地址",
    apiKeyLabel: "DPO 裁判 API 密钥",
    allowEmptyKey: true,
  });

  const modelId = nonEmpty(
    options.model ?? env.DPO_JUDGE_MODEL ?? env.LLM_MODEL,
    "DPO 裁判模型名称",
  );
  const baseConfig = readEngineConfig({
    ...env,
    LLM_BASE_URL: endpoint.baseUrl,
    LLM_MODEL: modelId,
    LLM_API_KEY: endpoint.apiKey,
  });

  const config: EngineConfig = {
    endpoint: {
      ...baseConfig.endpoint,
      minIntervalMs:
        parseOptionalInt(
          options.minIntervalMs !== undefined ? String(options.minIntervalMs) : env.DPO_JUDGE_MIN_INTERVAL_MS,
          "DPO_JUDGE_MIN_INTERVAL_MS",
          0,
          MAX_REQUEST_MIN_INTERVAL_MS,
        ) ?? baseConfig.endpoint.minIntervalMs,
    },
    maxTokens:
      parseOptionalInt(
        options.maxTokens !== undefined ? String(options.maxTokens) : env.DPO_JUDGE_MAX_TOKENS,
        "DPO_JUDGE_MAX_TOKENS",
        256,
        baseConfig.endpoint.contextWindow - 1,
      ) ?? 2048,
    timeoutMs:
      parseOptionalInt(
        options.timeoutMs !== undefined ? String(options.timeoutMs) : env.DPO_JUDGE_TIMEOUT_MS,
        "DPO_JUDGE_TIMEOUT_MS",
        1000,
        3_600_000,
      ) ?? baseConfig.timeoutMs,
    thinkingLevel:
      parseOptionalThinkingLevel(
        options.thinkingLevel ?? env.DPO_JUDGE_THINKING_LEVEL,
        "DPO_JUDGE_THINKING_LEVEL",
      ) ?? baseConfig.thinkingLevel,
  };

  return { client: createPiClient(config), modelId, config };
}
