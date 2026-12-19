import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Skill } from "./types.js";
import { normalizeText, sha256Hex } from "./utils.js";

/** Raw skill reader shared across domain asset loaders (skills are injected via user input, never systemPrompt). */
export async function readSkillFile(path: string, label: string): Promise<Skill> {
  const text = normalizeText(await readFile(path, "utf8"));
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!match) throw new Error(`${label} 需要 YAML frontmatter，并设置 status: placeholder 或 ready`);
  const statuses = [...match[1].matchAll(/^status:\s*(placeholder|ready)\s*$/gm)];
  if (statuses.length !== 1) throw new Error(`${label} 必须恰好设置一次 status: placeholder 或 ready`);
  const status = statuses[0][1] as Skill["status"];
  const body = match[2].trim();
  if (!body) throw new Error(`${label} 正文为空`);
  if (status === "ready" && /\bTODO\b|占位模式的输出/.test(body)) {
    throw new Error(`${label} 仍含 TODO 或占位输出段，请先填写规则再启用 ready`);
  }
  return { status, body, sha256: sha256Hex(text) };
}

/** Combine ordered rules for roles with a single input.skill field. */
export async function readSkillCombination(paths: string, label: string) {
  const files = paths.split(",").map(p => p.trim());
  if (files.some(p => !p)) throw Error(label + " Skill 路径为空");
  const absolute = files.map(p => resolve(p));
  const items = await Promise.all(absolute.map(p => readSkillFile(p, label)));
  if (items.length === 1) return { path: absolute[0], ...items[0] };
  if (items.some(s => s.status !== "ready")) throw Error(label + " 组合含未就绪规则");
  return {
    path: absolute.join(","),
    status: "ready" as const,
    body: items.map(s => s.body).join("\n\n"),
    sha256: sha256Hex(JSON.stringify(items.map(s => s.sha256))),
  };
}
