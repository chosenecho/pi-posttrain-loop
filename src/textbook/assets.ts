import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEFAULT_TEXTBOOK_PROMPTS_DIR, DEFAULT_TEXTBOOK_SKILLS_DIR } from "../shared/paths.js";
import { bindRolePrompt, type AssembledRole } from "../shared/prompt-loader.js";
import { nonEmpty } from "../shared/schema.js";
import { readSkillFile } from "../shared/skill-loader.js";
import { normalizeText } from "../shared/utils.js";
import {
  textbookFollowupRole,
  textbookJudgeRole,
  textbookPlanRole,
  textbookScenarioRole,
  textbookSolveRole,
  type TextbookFollowupContext,
  type TextbookFollowupOutput,
  type TextbookJudgeContext,
  type TextbookPlanContext,
  type TextbookReview,
  type TextbookScenarioContext,
  type TextbookScenarioOutput,
  type TextbookSolveContext,
} from "./roles.js";

export interface BoundTextbookRoles {
  readonly scenario: AssembledRole<TextbookScenarioContext, TextbookScenarioOutput>;
  readonly plan: AssembledRole<TextbookPlanContext, Record<string, unknown>>;
  readonly solve: AssembledRole<TextbookSolveContext, string>;
  readonly judge: AssembledRole<TextbookJudgeContext, TextbookReview>;
  readonly followup: AssembledRole<TextbookFollowupContext, TextbookFollowupOutput>;
}

async function readPromptFile(filePath: string, label: string): Promise<string> {
  const raw = await readFile(filePath, "utf8");
  return nonEmpty(normalizeText(raw), label);
}

/** Loads pure system prompts from `prompts/textbook/*.md` and binds them to static roles. */
export async function loadTextbookRoles(promptsDir = DEFAULT_TEXTBOOK_PROMPTS_DIR): Promise<BoundTextbookRoles> {
  const dir = resolve(promptsDir);
  const [scenarioPrompt, planPrompt, solvePrompt, judgePrompt, followupPrompt] = await Promise.all([
    readPromptFile(join(dir, "scenario.md"), "TEXTBOOK scenario 系统提示词"),
    readPromptFile(join(dir, "plan.md"), "TEXTBOOK plan 系统提示词"),
    readPromptFile(join(dir, "solve.md"), "TEXTBOOK solve 系统提示词"),
    readPromptFile(join(dir, "judge.md"), "TEXTBOOK judge 系统提示词"),
    readPromptFile(join(dir, "followup.md"), "TEXTBOOK followup 系统提示词"),
  ]);
  return {
    scenario: bindRolePrompt(textbookScenarioRole, scenarioPrompt),
    plan: bindRolePrompt(textbookPlanRole, planPrompt),
    solve: bindRolePrompt(textbookSolveRole, solvePrompt),
    judge: bindRolePrompt(textbookJudgeRole, judgePrompt),
    followup: bindRolePrompt(textbookFollowupRole, followupPrompt),
  };
}

export async function loadTextbookSkill(slot: "question-design" | "answer-style" | "quality-judge"): Promise<string> {
  const path = join(DEFAULT_TEXTBOOK_SKILLS_DIR, slot, "SKILL.md");
  const skill = await readSkillFile(path, path);
  if (skill.status !== "ready") throw new Error(`教材 SFT skill 尚未就绪：${path}`);
  return skill.body;
}

export async function loadTextbookDialogueSkills(): Promise<{ solve: string; judge: string }> {
  const [solve, judge] = await Promise.all([
    loadTextbookSkill("answer-style"),
    loadTextbookSkill("quality-judge"),
  ]);
  return { solve, judge };
}
