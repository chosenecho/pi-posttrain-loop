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
import { DEFAULT_CPT_PROMPTS_DIR, DEFAULT_SKILLS_DIR } from "../shared/paths.js";
import { nonEmpty } from "../shared/schema.js";
import { readSkillFile } from "../shared/skill-loader.js";
import type { SkillSnapshot } from "../shared/types.js";
import { normalizeText } from "../shared/utils.js";

export const DEFAULT_CPT_TIER_SKILL = join(DEFAULT_SKILLS_DIR, "cpt-tier", "SKILL.md");
export const DEFAULT_CPT_ESSAY_SKILL = join(DEFAULT_SKILLS_DIR, "cpt-rewrite-essay", "SKILL.md");
export const DEFAULT_CPT_NOTES_SKILL = join(DEFAULT_SKILLS_DIR, "cpt-rewrite-notes", "SKILL.md");
export const DEFAULT_CPT_SYNTHESIZE_SKILL = join(DEFAULT_SKILLS_DIR, "cpt-synthesize", "SKILL.md");
export const DEFAULT_CPT_JUDGE_SKILL = join(DEFAULT_SKILLS_DIR, "cpt-judge", "SKILL.md");

export interface CptTierAssets {
  readonly promptDir: string;
  readonly prompt: string;
  readonly skill: SkillSnapshot;
}

export interface CptRewriteAssets {
  readonly promptDir: string;
  readonly prompts: {
    readonly rewrite: string;
    readonly judge?: string;
  };
  readonly skills: {
    readonly rewrite: SkillSnapshot;
    readonly judge?: SkillSnapshot;
  };
}

export interface CptSynthesizeAssets {
  readonly promptDir: string;
  readonly prompts: {
    readonly synthesize: string;
    readonly judge?: string;
  };
  readonly skills: {
    readonly synthesize: SkillSnapshot;
    readonly judge?: SkillSnapshot;
  };
}

async function readPromptFile(filePath: string, label: string): Promise<string> {
  const raw = await readFile(filePath, "utf8");
  return nonEmpty(normalizeText(raw), label);
}

export async function loadCptSkill(name: string, filePath: string): Promise<SkillSnapshot> {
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

export async function loadCptTierAssets(options: {
  promptsDir?: string;
  skillsDir?: string;
  tierSkillPath?: string;
} = {}): Promise<CptTierAssets> {
  const promptDir = resolve(options.promptsDir ?? DEFAULT_CPT_PROMPTS_DIR);
  const skillPath = resolve(
    options.tierSkillPath ??
      (options.skillsDir ? join(options.skillsDir, "cpt-tier", "SKILL.md") : DEFAULT_CPT_TIER_SKILL),
  );
  const [prompt, skill] = await Promise.all([
    readPromptFile(join(promptDir, "tier.md"), "cpt.tier 系统提示词"),
    loadCptSkill("cpt-tier", skillPath),
  ]);
  return { promptDir, prompt, skill };
}

export async function loadCptRewriteAssets(options: {
  view: "v1_essay" | "v2_notes";
  promptsDir?: string;
  skillsDir?: string;
  rewriteSkillPath?: string;
  judgeSkillPath?: string;
  useLlmJudge?: boolean;
}): Promise<CptRewriteAssets> {
  const promptDir = resolve(options.promptsDir ?? DEFAULT_CPT_PROMPTS_DIR);
  const useLlmJudge = options.useLlmJudge ?? true;
  const skillFolder = options.view === "v1_essay" ? "cpt-rewrite-essay" : "cpt-rewrite-notes";
  const defaultRewriteSkill = options.view === "v1_essay" ? DEFAULT_CPT_ESSAY_SKILL : DEFAULT_CPT_NOTES_SKILL;
  const rewriteSkillPath = resolve(
    options.rewriteSkillPath ??
      (options.skillsDir ? join(options.skillsDir, skillFolder, "SKILL.md") : defaultRewriteSkill),
  );
  const judgeSkillPath = resolve(
    options.judgeSkillPath ??
      (options.skillsDir ? join(options.skillsDir, "cpt-judge", "SKILL.md") : DEFAULT_CPT_JUDGE_SKILL),
  );

  const [rewritePrompt, rewriteSkill, judgePrompt, judgeSkill] = await Promise.all([
    readPromptFile(join(promptDir, "rewrite.md"), "cpt.rewrite 系统提示词"),
    loadCptSkill(skillFolder, rewriteSkillPath),
    useLlmJudge
      ? readPromptFile(join(promptDir, "judge.md"), "cpt.judge 系统提示词")
      : Promise.resolve(undefined),
    useLlmJudge ? loadCptSkill("cpt-judge", judgeSkillPath) : Promise.resolve(undefined),
  ]);

  return {
    promptDir,
    prompts: {
      rewrite: rewritePrompt,
      ...(judgePrompt !== undefined ? { judge: judgePrompt } : {}),
    },
    skills: {
      rewrite: rewriteSkill,
      ...(judgeSkill !== undefined ? { judge: judgeSkill } : {}),
    },
  };
}

export async function loadCptSynthesizeAssets(options: {
  promptsDir?: string;
  skillsDir?: string;
  synthesizeSkillPath?: string;
  judgeSkillPath?: string;
  useLlmJudge?: boolean;
} = {}): Promise<CptSynthesizeAssets> {
  const promptDir = resolve(options.promptsDir ?? DEFAULT_CPT_PROMPTS_DIR);
  const useLlmJudge = options.useLlmJudge ?? true;
  const synthesizeSkillPath = resolve(
    options.synthesizeSkillPath ??
      (options.skillsDir ? join(options.skillsDir, "cpt-synthesize", "SKILL.md") : DEFAULT_CPT_SYNTHESIZE_SKILL),
  );
  const judgeSkillPath = resolve(
    options.judgeSkillPath ??
      (options.skillsDir ? join(options.skillsDir, "cpt-judge", "SKILL.md") : DEFAULT_CPT_JUDGE_SKILL),
  );

  const [synthesizePrompt, synthesizeSkill, judgePrompt, judgeSkill] = await Promise.all([
    readPromptFile(join(promptDir, "synthesize.md"), "cpt.synthesize 系统提示词"),
    loadCptSkill("cpt-synthesize", synthesizeSkillPath),
    useLlmJudge
      ? readPromptFile(join(promptDir, "judge.md"), "cpt.judge 系统提示词")
      : Promise.resolve(undefined),
    useLlmJudge ? loadCptSkill("cpt-judge", judgeSkillPath) : Promise.resolve(undefined),
  ]);

  return {
    promptDir,
    prompts: {
      synthesize: synthesizePrompt,
      ...(judgePrompt !== undefined ? { judge: judgePrompt } : {}),
    },
    skills: {
      synthesize: synthesizeSkill,
      ...(judgeSkill !== undefined ? { judge: judgeSkill } : {}),
    },
  };
}

/**
 * Reads independent `CPT_*` and `CPT_JUDGE_*` engine configs with fallback
 * to standard `LLM_*` variables in `.env` (preserving API-root credential isolation).
 */
export function readCptEngineConfigs(env: NodeJS.ProcessEnv = process.env): {
  writer: EngineConfig;
  judge: EngineConfig;
} {
  const writerEndpoint = resolveApiEndpoint({
    baseUrl: env.CPT_BASE_URL?.trim() || env.LLM_BASE_URL,
    apiKey: env.CPT_API_KEY,
    fallbacks: [{ baseUrl: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY }],
    baseUrlLabel: "CPT_BASE_URL / LLM_BASE_URL",
    apiKeyLabel: "CPT_API_KEY",
  });
  const writerBase = readEngineConfig({
    ...env,
    LLM_BASE_URL: writerEndpoint.baseUrl,
    LLM_MODEL: env.CPT_MODEL?.trim() || env.LLM_MODEL,
    LLM_API_KEY: writerEndpoint.apiKey,
  });
  const writer: EngineConfig = {
    endpoint: {
      ...writerBase.endpoint,
      minIntervalMs:
        parseOptionalInt(env.CPT_MIN_INTERVAL_MS, "CPT_MIN_INTERVAL_MS", 0, MAX_REQUEST_MIN_INTERVAL_MS) ??
        writerBase.endpoint.minIntervalMs,
    },
    maxTokens:
      parseOptionalInt(env.CPT_MAX_TOKENS, "CPT_MAX_TOKENS", 256, writerBase.endpoint.contextWindow - 1) ??
      writerBase.maxTokens,
    timeoutMs:
      parseOptionalInt(env.CPT_TIMEOUT_MS, "CPT_TIMEOUT_MS", 1000, 3_600_000) ?? writerBase.timeoutMs,
    thinkingLevel:
      parseOptionalThinkingLevel(env.CPT_THINKING_LEVEL, "CPT_THINKING_LEVEL") ?? writerBase.thinkingLevel,
  };

  const judgeEndpoint = resolveApiEndpoint({
    baseUrl: env.CPT_JUDGE_BASE_URL?.trim() || env.LLM_BASE_URL?.trim() || writerEndpoint.baseUrl,
    apiKey: env.CPT_JUDGE_API_KEY,
    fallbacks: [{ baseUrl: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY }, writerEndpoint],
    baseUrlLabel: "CPT_JUDGE_BASE_URL / LLM_BASE_URL / CPT_BASE_URL",
    apiKeyLabel: "CPT_JUDGE_API_KEY",
  });
  const judgeBase = readEngineConfig({
    ...env,
    LLM_BASE_URL: judgeEndpoint.baseUrl,
    LLM_MODEL: env.CPT_JUDGE_MODEL?.trim() || env.LLM_MODEL || env.CPT_MODEL,
    LLM_API_KEY: judgeEndpoint.apiKey,
  });
  const judge: EngineConfig = {
    endpoint: {
      ...judgeBase.endpoint,
      minIntervalMs:
        parseOptionalInt(
          env.CPT_JUDGE_MIN_INTERVAL_MS,
          "CPT_JUDGE_MIN_INTERVAL_MS",
          0,
          MAX_REQUEST_MIN_INTERVAL_MS,
        ) ?? judgeBase.endpoint.minIntervalMs,
    },
    maxTokens: judgeBase.maxTokens,
    timeoutMs: judgeBase.timeoutMs,
    thinkingLevel:
      parseOptionalThinkingLevel(env.CPT_JUDGE_THINKING_LEVEL, "CPT_JUDGE_THINKING_LEVEL") ??
      judgeBase.thinkingLevel,
  };

  return { writer, judge };
}

export function createCptClient(configs: { writer: EngineConfig; judge: EngineConfig }): PiClient {
  const writerClient = createPiClient(configs.writer);
  const judgeClient = createPiClient(configs.judge);
  return {
    execute(request) {
      return request.roleId === "cpt.judge"
        ? judgeClient.execute(request)
        : writerClient.execute(request);
    },
  };
}
