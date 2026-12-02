import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assertSkillIsolationPolicy } from "../engine/index.js";
import { DEFAULT_EVAL_PROMPTS_DIR, DEFAULT_EVAL_SKILLS_DIR } from "../shared/paths.js";
import { nonEmpty } from "../shared/schema.js";
import { readSkillFile } from "../shared/skill-loader.js";
import type { Skill } from "../shared/types.js";
import { assembleCalibrationRoles, assembleEvalBuildRoles } from "./roles.js";

export { DEFAULT_EVAL_PROMPTS_DIR, DEFAULT_EVAL_SKILLS_DIR };
export const DEFAULT_CANDIDATE_SYSTEM_PROMPT_PATH = join(DEFAULT_EVAL_PROMPTS_DIR, "candidate-system.md");

export async function loadDefaultCandidateSystemPrompt(
  promptPath: string = DEFAULT_CANDIDATE_SYSTEM_PROMPT_PATH,
): Promise<string> {
  const raw = await readFile(promptPath, "utf8");
  return nonEmpty(raw.replace(/^\uFEFF/, ""), "默认候选模型系统提示词（prompts/eval/candidate-system.md）");
}

export type CandidateSystemPromptSource =
  | "cli"
  | "cli_file"
  | "env"
  | "env_file"
  | "default_file"
  | "none"
  | "resume_inherit";

export interface ResolveCandidateSystemPromptOptions {
  systemPrompt?: string;
  systemPromptFile?: string;
  noSystemPrompt?: boolean;
  isResuming?: boolean;
  env?: NodeJS.ProcessEnv;
  defaultPromptPath?: string;
}

export interface ResolvedCandidateSystemPrompt {
  systemPrompt: string | null | undefined;
  source: CandidateSystemPromptSource;
}

export async function resolveCandidateSystemPrompt(
  options: ResolveCandidateSystemPromptOptions = {},
): Promise<ResolvedCandidateSystemPrompt> {
  const cliCount =
    Number(options.systemPrompt !== undefined) +
    Number(options.systemPromptFile !== undefined) +
    Number(Boolean(options.noSystemPrompt));
  if (cliCount > 1) {
    throw new Error("--system-prompt、--system-prompt-file 与 --no-system-prompt 不能同时指定");
  }

  if (options.noSystemPrompt) {
    return { systemPrompt: null, source: "none" };
  }
  if (options.systemPrompt !== undefined) {
    return { systemPrompt: nonEmpty(options.systemPrompt, "--system-prompt"), source: "cli" };
  }
  if (options.systemPromptFile !== undefined) {
    const raw = await readFile(resolve(options.systemPromptFile), "utf8");
    return {
      systemPrompt: nonEmpty(raw.replace(/^\uFEFF/, ""), "--system-prompt-file"),
      source: "cli_file",
    };
  }
  if (options.isResuming) {
    return { systemPrompt: undefined, source: "resume_inherit" };
  }

  const env = options.env ?? process.env;
  const envPrompt = env.CANDIDATE_LLM_SYSTEM_PROMPT?.trim();
  const envPromptFile = env.CANDIDATE_LLM_SYSTEM_PROMPT_FILE?.trim();
  if (envPrompt && envPromptFile) {
    throw new Error("CANDIDATE_LLM_SYSTEM_PROMPT 与 CANDIDATE_LLM_SYSTEM_PROMPT_FILE 不能同时设置");
  }
  if (envPrompt) {
    return { systemPrompt: envPrompt, source: "env" };
  }
  if (envPromptFile) {
    const raw = await readFile(resolve(envPromptFile), "utf8");
    return {
      systemPrompt: nonEmpty(raw.replace(/^\uFEFF/, ""), "CANDIDATE_LLM_SYSTEM_PROMPT_FILE"),
      source: "env_file",
    };
  }

  const defaultPrompt = await loadDefaultCandidateSystemPrompt(options.defaultPromptPath);
  return { systemPrompt: defaultPrompt, source: "default_file" };
}

export function assertAllowedEvalSkillPath(filePath: string): void {
  assertSkillIsolationPolicy("eval-only", filePath, "评测 Skill");
}

export async function readEvalSkill(path: string, label: string): Promise<Skill> {
  assertAllowedEvalSkillPath(path);
  return readSkillFile(path, label);
}

export interface EvalSkillSnapshot {
  name: string;
  path: string;
  status: Skill["status"];
  sha256: string;
}

export interface EvalBuildPrompts {
  probeWriter: string;
  probeCritic: string;
  reference: string;
  verifier: string;
  adversary: string;
}

export interface EvalBuildPromptBundle {
  prompts: EvalBuildPrompts;
  skills: EvalSkillSnapshot[];
  allReady: boolean;
}

export interface CalibrationPrompts {
  bareAnswer: string;
  evalGrader: string;
}

export interface CalibrationPromptBundle {
  prompts: CalibrationPrompts;
  skills: EvalSkillSnapshot[];
  allReady: boolean;
}

export async function loadEvalBuildPromptBundle(options: {
  promptsDir?: string;
  skillsDir?: string;
  answerStylePath?: string;
} = {}): Promise<EvalBuildPromptBundle> {
  const compiled = await assembleEvalBuildRoles(options);
  const skills: EvalSkillSnapshot[] = [
    ...compiled.probeWriter.skillSnapshots,
    ...compiled.probeCritic.skillSnapshots,
    ...compiled.reference.skillSnapshots,
    ...compiled.verifier.skillSnapshots,
    ...compiled.adversary.skillSnapshots,
  ].map((s) => ({
    name: s.name,
    path: s.path ?? "",
    status: s.status,
    sha256: s.sha256,
  }));

  return {
    prompts: {
      probeWriter: compiled.probeWriter.systemPrompt,
      probeCritic: compiled.probeCritic.systemPrompt,
      reference: compiled.reference.systemPrompt,
      verifier: compiled.verifier.systemPrompt,
      adversary: compiled.adversary.systemPrompt,
    },
    skills,
    allReady: skills.every((s) => s.status === "ready"),
  };
}

export async function loadCalibrationPromptBundle(options: {
  promptsDir?: string;
  skillsDir?: string;
} = {}): Promise<CalibrationPromptBundle> {
  const compiled = await assembleCalibrationRoles(options);
  const skills: EvalSkillSnapshot[] = compiled.evalGrader.skillSnapshots.map((s) => ({
    name: s.name,
    path: s.path ?? "",
    status: s.status,
    sha256: s.sha256,
  }));

  return {
    prompts: {
      bareAnswer: compiled.bareAnswer.systemPrompt,
      evalGrader: compiled.evalGrader.systemPrompt,
    },
    skills,
    allReady: skills.every((s) => s.status === "ready"),
  };
}
