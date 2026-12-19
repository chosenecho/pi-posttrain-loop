import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_SKILLS_DIR, DEFAULT_PROMPTS_DIR } from "../../shared/paths.js";
import { readSkillFile } from "../../shared/skill-loader.js";
import { sha256Hex } from "../../shared/utils.js";

export const roles = ["question", "answer", "judge", "followup"] as const;
export type Role = (typeof roles)[number];
export type Selection = Record<Role, readonly string[]>;
export const ordinary: Selection = {
  question: ["ordinary"],
  answer: ["explain", "style"],
  judge: ["grounding", "relevance"],
  followup: ["deepen"],
};
export const distinction: Selection = {
  ...ordinary,
  question: ["scenario", "distinction"],
};
export const id = (...items: unknown[]) => sha256Hex(JSON.stringify(items));
export async function recipe(
  selection: Selection,
  limit = 2,
  turns = 1,
  attempts = 3,
  requirements = "准确、自然、独立可读，使用中文回答。",
) {
  for (const n of [limit, turns, attempts])
    if (!Number.isSafeInteger(n) || n < 1) throw Error("数量必须为正整数");
  const definitions = await Promise.all(
    roles.map(async (role) => {
      const prompt = await readFile(
        join(DEFAULT_PROMPTS_DIR, "production", role + ".md"),
        "utf8",
      );
      if (!selection[role].length) throw Error("缺少 " + role + " Skill");
      const skills = await Promise.all(
        selection[role].map(async (name) => {
          if (!/^[\w-]+(?:\/[\w-]+)*$/.test(name))
            throw Error("无效 Skill 名称");
          const skill = await readSkillFile(
            join(
              DEFAULT_SKILLS_DIR,
              name.includes("/") ? name : "production/" + name,
              "SKILL.md",
            ),
            name,
          );
          if (skill.status !== "ready") throw Error("未就绪 " + name);
          return { name, ...skill };
        }),
      );
      return { role, prompt, skills };
    }),
  );
  const steps = Object.fromEntries(
    definitions.map((d) => [d.role, d]),
  ) as Record<Role, (typeof definitions)[number]>;
  const questions = id(
    "question-v1",
    limit,
    steps.question.prompt,
    steps.question.skills.map((s) => s.sha256),
  );
  const dialogue = id(
    "dialogue-v1",
    definitions.slice(1),
    requirements,
    turns,
    attempts,
  );
  return { steps, questions, dialogue, requirements, limit, turns, attempts };
}
export type Recipe = Awaited<ReturnType<typeof recipe>>;
