import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { composeSystemPromptWithSkills } from "../engine/index.js";
import { DEFAULT_PROMPTS_DIR } from "../shared/paths.js";
import { nonEmpty } from "../shared/schema.js";
import type { Role, SystemPrompts } from "../shared/types.js";

export { DEFAULT_PROMPTS_DIR };

export async function readSystemPrompts(directory = DEFAULT_PROMPTS_DIR): Promise<SystemPrompts> {
  async function load(role: Role): Promise<string> {
    return nonEmpty(await readFile(join(directory, `${role}.md`), "utf8"), `${role} 系统提示词`);
  }
  const [question, answer, judge] = await Promise.all([load("question"), load("answer"), load("judge")]);
  return { question, answer, judge };
}

export async function readQuestionGeneratorPrompt(directory = DEFAULT_PROMPTS_DIR): Promise<string> {
  return nonEmpty(await readFile(join(directory, "question-generator.md"), "utf8"), "问题生成系统提示词");
}

export async function readFollowupPrompt(directory = DEFAULT_PROMPTS_DIR): Promise<string> {
  return nonEmpty(await readFile(join(directory, "followup.md"), "utf8"), "followup 系统提示词");
}

export function questionPrompt(systemPrompt: string, skillBody: string): string {
  return composeSystemPromptWithSkills(systemPrompt, [{ xmlTag: "question-design", body: skillBody }]);
}

export function followupPrompt(systemPrompt: string, skillBody: string): string {
  return composeSystemPromptWithSkills(systemPrompt, [{ xmlTag: "followup-strategy", body: skillBody }]);
}

export function answerPrompt(systemPrompt: string, skillBody: string): string {
  return composeSystemPromptWithSkills(systemPrompt, [{ xmlTag: "answer-style", body: skillBody }]);
}

export function judgePrompt(systemPrompt: string, skillBody: string): string {
  return composeSystemPromptWithSkills(systemPrompt, [{ xmlTag: "judging-skill", body: skillBody }]);
}
