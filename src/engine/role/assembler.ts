import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { nonEmpty } from "../../shared/schema.js";
import { isEvalSkillPath, readSkillFile } from "../../shared/skill-loader.js";
import type { Skill, SkillSnapshot } from "../../shared/types.js";
import { normalizeText, sha256Hex } from "../../shared/utils.js";
import type {
  AssembleRoleOptions,
  CompiledRole,
  PromptSource,
  RoleSpec,
  SkillIsolationPolicy,
} from "./types.js";

/** Training-only skills that MUST NEVER be loaded by isolated eval roles. */
const FORBIDDEN_TRAINING_SKILL_NAMES = new Set([
  "question-design",
  "followup-strategy",
  "quality-judge",
  "reasoning-writer",
  "reasoning-judge",
]);

function skillDirName(filePath: string): string {
  return basename(dirname(resolve(filePath))).toLowerCase();
}

export function assertSkillIsolationPolicy(
  policy: SkillIsolationPolicy,
  filePath: string,
  label: string,
): void {
  if (policy === "any") return;
  if (policy === "train-only") {
    if (isEvalSkillPath(filePath)) {
      throw new Error(`${label}：训练角色禁止加载测试集专用 Skill（skills/eval/*）：${filePath}`);
    }
    return;
  }
  // policy === "eval-only"
  const name = skillDirName(filePath);
  if (FORBIDDEN_TRAINING_SKILL_NAMES.has(name)) {
    throw new Error(`评测 Skill 隔离拦截：禁止评测角色加载训练专属 Skill "${name}"（${filePath}）`);
  }
  if (name === "answer-style") return;
  if (!isEvalSkillPath(filePath)) {
    throw new Error(`评测 Skill 隔离拦截：评测专属 Skill 必须位于 skills/eval/ 目录下（收到：${filePath}）`);
  }
}

async function resolvePromptText(source: PromptSource): Promise<string> {
  if (source.kind === "inline") {
    return nonEmpty(normalizeText(source.text), source.label);
  }
  const raw = await readFile(source.path, "utf8");
  return nonEmpty(normalizeText(raw), source.label);
}

export function composeSystemPromptWithSkills(
  basePrompt: string,
  sections: ReadonlyArray<{ xmlTag: string; body: string }>,
): string {
  if (sections.length === 0) return basePrompt;
  const blocks = sections.map(({ xmlTag, body }) => `<${xmlTag}>\n${body}\n</${xmlTag}>`);
  return `${basePrompt}\n\n${blocks.join("\n\n")}`;
}

/**
 * Compiles a `RoleSpec` with its bound prompt & skills once before a loop runs:
 * validates isolation policies, composes XML-wrapped skill sections, and captures
 * immutable SHA-256 audit snapshots so the hot loop performs zero disk I/O.
 */
export async function assembleRole<TContext, TOutput, TToolDeps = void>(
  spec: RoleSpec<TContext, TOutput, TToolDeps>,
  options: AssembleRoleOptions<TToolDeps> = {},
): Promise<CompiledRole<TContext, TOutput, TToolDeps>> {
  const promptSource = options.promptOverride ?? spec.prompt;
  const basePrompt = await resolvePromptText(promptSource);

  const slots = spec.skillSlots ?? [];
  const bindingMap = new Map<string, { path?: string; skill?: Skill }>();
  for (const binding of options.skills ?? []) {
    if (bindingMap.has(binding.slot)) {
      throw new Error(`角色 ${spec.id} 重复绑定 Skill 槽位 "${binding.slot}"`);
    }
    if (!slots.some((slot) => slot.name === binding.slot)) {
      throw new Error(`角色 ${spec.id} 未声明 Skill 槽位 "${binding.slot}"`);
    }
    bindingMap.set(binding.slot, binding);
  }

  const sections: Array<{ xmlTag: string; body: string }> = [];
  const skillSnapshots: SkillSnapshot[] = [];

  for (const slot of slots) {
    const binding = bindingMap.get(slot.name);
    if (!binding || (!binding.path && !binding.skill)) {
      if (slot.required) {
        throw new Error(`角色 ${spec.id} 缺少必需的 Skill 槽位 "${slot.name}"`);
      }
      continue;
    }
    if (binding.path) {
      assertSkillIsolationPolicy(slot.policy, binding.path, `角色 ${spec.id} / ${slot.name}`);
    }
    const loaded: Skill = binding.skill ?? await readSkillFile(binding.path!, `${spec.id}:${slot.name}`);
    sections.push({ xmlTag: slot.xmlTag, body: loaded.body });
    skillSnapshots.push({
      name: slot.name,
      ...(binding.path ? { path: binding.path } : {}),
      status: loaded.status,
      body: loaded.body,
      sha256: loaded.sha256,
    });
  }

  const systemPrompt = composeSystemPromptWithSkills(basePrompt, sections);
  return Object.freeze({
    spec,
    systemPrompt,
    promptSha256: sha256Hex(systemPrompt),
    skillSnapshots: Object.freeze(skillSnapshots),
    toolDeps: options.toolDeps as TToolDeps,
  });
}
