import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEFAULT_EVAL_PROMPTS_DIR, DEFAULT_EVAL_SKILLS_DIR } from "../shared/paths.js";
import { nonEmpty } from "../shared/schema.js";
import { readSkillCombination } from "../shared/skill-loader.js";
import type { SkillSnapshot } from "../shared/types.js";
import { normalizeText } from "../shared/utils.js";

export { DEFAULT_EVAL_PROMPTS_DIR, DEFAULT_EVAL_SKILLS_DIR };
export const DEFAULT_CANDIDATE_SYSTEM_PROMPT_PATH = join(DEFAULT_EVAL_PROMPTS_DIR, "candidate-system.md");
const DEFAULT_ANSWER_STYLE_SKILL_PATH = join(DEFAULT_EVAL_SKILLS_DIR, "answer-style", "SKILL.md");

export type EvalSkillSnapshot = SkillSnapshot;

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

async function readPromptFile(filePath: string, label: string): Promise<string> {
  const raw = await readFile(filePath, "utf8");
  return nonEmpty(normalizeText(raw), label);
}

async function loadEvalSkill(name: string, filePath: string): Promise<EvalSkillSnapshot> {
  const loaded = await readSkillCombination(filePath, name);
  return {
    name,
    path: loaded.path,
    status: loaded.status,
    body: loaded.body,
    sha256: loaded.sha256,
  };
}

export interface EvalBuildPrompts {
  probeWriter: string;
  probeCritic: string;
  reference: string;
  verifier: string;
  adversary: string;
}

export interface EvalBuildAssets {
  /** Pure system prompts from `prompts/eval/*.md` (never mixed with skill XML). */
  prompts: EvalBuildPrompts;
  /** Skills loaded independently to be injected via user JSON input. */
  skills: EvalSkillSnapshot[];
  allReady: boolean;
}

export interface CalibrationPrompts {
  bareAnswer: string;
  evalGrader: string;
}

export interface CalibrationAssets {
  prompts: CalibrationPrompts;
  skills: EvalSkillSnapshot[];
  allReady: boolean;
}

export function findSkillBody(skills: readonly EvalSkillSnapshot[] | undefined, name: string): string | undefined {
  return skills?.find((s) => s.name === name)?.body;
}

/** Loads decoupled pure prompts and skills for eval probe building. */
export async function loadEvalBuildAssets(options: {
  promptsDir?: string;
  skillsDir?: string;
  answerStylePath?: string;
  designSkillPath?: string;
  criticSkillPath?: string;
  verifierSkillPath?: string;
} = {}): Promise<EvalBuildAssets> {
  const promptsDir = resolve(options.promptsDir ?? DEFAULT_EVAL_PROMPTS_DIR);
  const skillsDir = resolve(options.skillsDir ?? DEFAULT_EVAL_SKILLS_DIR);
  const answerStylePath = options.answerStylePath ?? DEFAULT_ANSWER_STYLE_SKILL_PATH;

  const [
    probeWriter,
    probeCritic,
    reference,
    verifier,
    adversary,
    probeDesignSkill,
    probeCriticSkill,
    answerStyleSkill,
    probeAnswerSkill,
    verifierSkill,
    adversarySkill,
  ] = await Promise.all([
    readPromptFile(join(promptsDir, "probe-writer.md"), "probe-writer 系统提示词"),
    readPromptFile(join(promptsDir, "probe-critic.md"), "probe-critic 系统提示词"),
    readPromptFile(join(promptsDir, "reference.md"), "reference 系统提示词"),
    readPromptFile(join(promptsDir, "verifier.md"), "verifier 系统提示词"),
    readPromptFile(join(promptsDir, "adversary.md"), "adversary 系统提示词"),
    loadEvalSkill("probe-design", options.designSkillPath ?? join(skillsDir, "probe-design", "SKILL.md")),
    loadEvalSkill("probe-critic", options.criticSkillPath ?? join(skillsDir, "probe-critic", "SKILL.md")),
    loadEvalSkill("answer-style", answerStylePath),
    loadEvalSkill("probe-answer", join(skillsDir, "probe-answer", "SKILL.md")),
    loadEvalSkill("reference-verifier", options.verifierSkillPath ?? join(skillsDir, "reference-verifier", "SKILL.md")),
    loadEvalSkill("adversary-tactics", join(skillsDir, "adversary-tactics", "SKILL.md")),
  ]);

  const skills: EvalSkillSnapshot[] = [
    probeDesignSkill,
    probeCriticSkill,
    answerStyleSkill,
    probeAnswerSkill,
    verifierSkill,
    adversarySkill,
  ];

  return {
    prompts: { probeWriter, probeCritic, reference, verifier, adversary },
    skills,
    allReady: skills.every((s) => s.status === "ready"),
  };
}

/** Loads decoupled pure prompts and skills for calibration and grading. */
export async function loadCalibrationAssets(options: {
  promptsDir?: string;
  skillsDir?: string;
} = {}): Promise<CalibrationAssets> {
  const promptsDir = resolve(options.promptsDir ?? DEFAULT_EVAL_PROMPTS_DIR);
  const skillsDir = resolve(options.skillsDir ?? DEFAULT_EVAL_SKILLS_DIR);

  const [bareAnswer, evalGrader, evalGraderSkill] = await Promise.all([
    readPromptFile(join(promptsDir, "bare-answer.md"), "bare-answer 系统提示词"),
    readPromptFile(join(promptsDir, "grader.md"), "grader 系统提示词"),
    loadEvalSkill("eval-grader", join(skillsDir, "eval-grader", "SKILL.md")),
  ]);

  const skills: EvalSkillSnapshot[] = [evalGraderSkill];
  return {
    prompts: { bareAnswer, evalGrader },
    skills,
    allReady: skills.every((s) => s.status === "ready"),
  };
}
