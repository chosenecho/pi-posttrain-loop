import { nonEmpty } from "./schema.js";
import type { SkillSnapshot } from "./types.js";
import { normalizeText, sha256Hex } from "./utils.js";

export type PromptSource =
  | { readonly kind: "file"; readonly path: string; readonly label: string }
  | { readonly kind: "inline"; readonly text: string; readonly label: string };

/**
 * Pure domain role contract: static prompt asset metadata, whitelist input
 * projection (`toPayload`), and pure output parser (`parse`).
 * Skills are decoupled from system prompts and injected explicitly via user JSON input.
 */
export interface RoleSpec<TInput, TOutput> {
  readonly id: string;
  readonly prompt: PromptSource;
  /** Whitelist projection deciding which fields reach the model (e.g. CoT source-blindness). */
  readonly toPayload: (input: TInput) => Record<string, unknown>;
  /** Pure output contract parser; called explicitly by the caller after persisting raw output. */
  readonly parse: (raw: string, input: TInput) => TOutput;
}

export interface AssembledRole<TInput, TOutput> {
  readonly id: string;
  readonly spec: RoleSpec<TInput, TOutput>;
  readonly systemPrompt: string;
  readonly promptSha256: string;
  readonly skillSnapshots: readonly SkillSnapshot[];
  readonly toPayload: (input: TInput) => Record<string, unknown>;
  readonly parse: (raw: string, input: TInput) => TOutput;
}

export type CompiledRole<TInput, TOutput> = AssembledRole<TInput, TOutput>;

export function defineRole<TInput, TOutput>(
  spec: RoleSpec<TInput, TOutput>,
): RoleSpec<TInput, TOutput> {
  return spec;
}

/** Binds an already-frozen pure system prompt string to a `RoleSpec` with zero disk I/O. */
export function bindRolePrompt<TInput, TOutput>(
  spec: RoleSpec<TInput, TOutput>,
  frozenSystemPrompt: string,
  frozenSkills: readonly SkillSnapshot[] = [],
): AssembledRole<TInput, TOutput> {
  const systemPrompt = nonEmpty(normalizeText(frozenSystemPrompt), `${spec.id} 冻结系统提示词`);
  return Object.freeze({
    id: spec.id,
    spec,
    systemPrompt,
    promptSha256: sha256Hex(systemPrompt),
    skillSnapshots: Object.freeze([...frozenSkills]),
    toPayload: spec.toPayload,
    parse: spec.parse,
  });
}
