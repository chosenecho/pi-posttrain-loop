import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEFAULT_PROMPTS_DIR, DEFAULT_SKILLS_DIR } from "../shared/paths.js";
import { nonEmpty } from "../shared/schema.js";
import { readSkillFile } from "../shared/skill-loader.js";
import type { SftProfile, SkillSnapshot } from "../shared/types.js";
import { normalizeText } from "../shared/utils.js";

export type SftSkillSlot = "question-design" | "answer-style" | "quality-judge" | "followup-strategy";

export interface SftSkillOverrides {
  readonly questionSkill?: string;
  readonly answerStyle?: string;
  readonly qualityJudge?: string;
  readonly followupSkill?: string;
}

export interface QuestionAssets {
  /** Pure system prompt from `prompts/question-generator.md` (never mixed with skill text). */
  readonly systemPrompt: string;
  /** Skill loaded independently to be passed inside `input.skill`. */
  readonly skill?: SkillSnapshot;
}

export interface DialogueAssets {
  readonly promptDir: string;
  /** Pure system prompts from `prompts/*.md` (never mixed with skill text). */
  readonly prompts: {
    readonly answer: string;
    readonly judge: string;
    readonly followup?: string;
  };
  /** Skills loaded independently to be passed inside each role's `input.skill`. */
  readonly skills: {
    readonly answer?: SkillSnapshot;
    readonly judge?: SkillSnapshot;
    readonly followup?: SkillSnapshot;
  };
  readonly rubricReady: boolean;
}

export function resolveProfileSkillPath(
  profile: SftProfile,
  slot: SftSkillSlot,
  skillsDir = DEFAULT_SKILLS_DIR,
): string {
  return resolve(join(skillsDir, profile, slot, "SKILL.md"));
}

async function readPromptFile(filePath: string, label: string): Promise<string> {
  const raw = await readFile(filePath, "utf8");
  return nonEmpty(normalizeText(raw), label);
}

async function resolveAnswerPromptPath(promptDir: string, profile?: SftProfile): Promise<string> {
  if (profile === "search" || profile === "todo" || profile === "clarify") {
    const dedicated = join(promptDir, `answer-${profile}.md`);
    try {
      await readFile(dedicated, "utf8");
      return dedicated;
    } catch {
      return join(promptDir, "answer.md");
    }
  }
  return join(promptDir, "answer.md");
}

export async function loadSftSkill(
  slot: SftSkillSlot,
  filePath: string,
): Promise<SkillSnapshot> {
  const absPath = resolve(filePath);
  const loaded = await readSkillFile(absPath, slot);
  return {
    name: slot,
    path: absPath,
    status: loaded.status,
    body: loaded.body,
    sha256: loaded.sha256,
  };
}

/** Loads decoupled `systemPrompt` and optional `skill` for Stage 1 (question generation). */
export async function loadQuestionAssets(options: {
  profile?: SftProfile;
  promptsDir?: string;
  skillsDir?: string;
  promptPath?: string;
  skillPath?: string;
} = {}): Promise<QuestionAssets> {
  const promptDir = resolve(options.promptsDir ?? DEFAULT_PROMPTS_DIR);
  const promptPath = resolve(options.promptPath ?? join(promptDir, "question-generator.md"));
  const resolvedSkillPath = options.skillPath
    ? resolve(options.skillPath)
    : options.profile
      ? resolveProfileSkillPath(options.profile, "question-design", options.skillsDir)
      : undefined;

  const [systemPrompt, skill] = await Promise.all([
    readPromptFile(promptPath, "问题生成系统提示词"),
    resolvedSkillPath ? loadSftSkill("question-design", resolvedSkillPath) : Promise.resolve(undefined),
  ]);

  return {
    systemPrompt,
    ...(skill ? { skill } : {}),
  };
}

/** Loads decoupled `prompts` and `skills` for Stage 2 (dialogue answer / judge / followup). */
export async function loadDialogueAssets(options: {
  profile?: SftProfile;
  maxTurns: number;
  promptsDir?: string;
  skillsDir?: string;
  skillOverrides?: SftSkillOverrides;
}): Promise<DialogueAssets> {
  const promptDir = resolve(options.promptsDir ?? DEFAULT_PROMPTS_DIR);
  const ov = options.skillOverrides ?? {};
  const answerPromptPath = await resolveAnswerPromptPath(promptDir, options.profile);

  const answerSkillPath = ov.answerStyle
    ? resolve(ov.answerStyle)
    : options.profile
      ? resolveProfileSkillPath(options.profile, "answer-style", options.skillsDir)
      : undefined;
  const judgeSkillPath = ov.qualityJudge
    ? resolve(ov.qualityJudge)
    : options.profile
      ? resolveProfileSkillPath(options.profile, "quality-judge", options.skillsDir)
      : undefined;
  const followupSkillPath = options.maxTurns > 1
    ? ov.followupSkill
      ? resolve(ov.followupSkill)
      : options.profile
        ? resolveProfileSkillPath(options.profile, "followup-strategy", options.skillsDir)
        : undefined
    : undefined;

  const [answerPrompt, judgePrompt, followupPrompt, answerSkill, judgeSkill, followupSkill] = await Promise.all([
    readPromptFile(answerPromptPath, "回答系统提示词"),
    readPromptFile(join(promptDir, "judge.md"), "质检系统提示词"),
    options.maxTurns > 1
      ? readPromptFile(join(promptDir, "followup.md"), "多轮追问系统提示词")
      : Promise.resolve(undefined),
    answerSkillPath ? loadSftSkill("answer-style", answerSkillPath) : Promise.resolve(undefined),
    judgeSkillPath ? loadSftSkill("quality-judge", judgeSkillPath) : Promise.resolve(undefined),
    followupSkillPath ? loadSftSkill("followup-strategy", followupSkillPath) : Promise.resolve(undefined),
  ]);

  const rubricReady = judgeSkill ? judgeSkill.status === "ready" : true;

  return {
    promptDir,
    prompts: {
      answer: answerPrompt,
      judge: judgePrompt,
      ...(followupPrompt !== undefined ? { followup: followupPrompt } : {}),
    },
    skills: {
      ...(answerSkill ? { answer: answerSkill } : {}),
      ...(judgeSkill ? { judge: judgeSkill } : {}),
      ...(followupSkill ? { followup: followupSkill } : {}),
    },
    rubricReady,
  };
}
