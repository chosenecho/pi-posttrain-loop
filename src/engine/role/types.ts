import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Skill, SkillSnapshot } from "../../shared/types.js";
import type { ThinkingLevel, ToolRuntimeHooks } from "../runtime/types.js";

export type SkillIsolationPolicy = "train-only" | "eval-only" | "any";

export interface SkillSlot {
  /** Logical slot name used in bindings and audit snapshots (e.g. "answer-style"). */
  readonly name: string;
  /** XML wrapper tag injected into the compiled system prompt (e.g. "answer-style"). */
  readonly xmlTag: string;
  readonly required?: boolean;
  /** Compile-time isolation guard preventing cross-contamination between train and eval skills. */
  readonly policy: SkillIsolationPolicy;
}

export type PromptSource =
  | { readonly kind: "file"; readonly path: string; readonly label: string }
  | { readonly kind: "inline"; readonly text: string; readonly label: string };

/**
 * Self-contained declarative specification for a single agent role.
 *
 * A role defines its system prompt, optional skill slots (with isolation policy),
 * input visibility projection (type-level isolation such as CoT source-blindness),
 * output parsing contract, and optional tool assembly.
 */
export interface RoleSpec<TContext, TOutput, TToolDeps = void> {
  readonly id: string;
  readonly prompt: PromptSource;
  readonly skillSlots?: readonly SkillSlot[];
  readonly defaultThinking?: ThinkingLevel;
  readonly defaultMaxToolRounds?: number | ((ctx: TContext, deps: TToolDeps) => number);
  readonly stopAfterToolReceipt?: boolean;
  readonly buildInput: (ctx: TContext) => Record<string, unknown>;
  readonly parseOutput: (raw: string, ctx: TContext) => TOutput;
  readonly buildTools?: (
    ctx: TContext,
    deps: TToolDeps,
    hooks: ToolRuntimeHooks,
  ) => readonly AgentTool[];
}

export interface RoleSkillBinding {
  readonly slot: string;
  readonly path?: string;
  /** Pre-loaded skill object (e.g. from CLI/tests); path is still checked when provided. */
  readonly skill?: Skill;
}

export interface AssembleRoleOptions<TToolDeps = void> {
  /** Override the spec's default prompt source (e.g. dedicated prompt file or preloaded text). */
  readonly promptOverride?: PromptSource;
  readonly skills?: readonly RoleSkillBinding[];
  readonly toolDeps?: TToolDeps;
}

export interface CompiledRole<TContext, TOutput, TToolDeps = void> {
  readonly spec: RoleSpec<TContext, TOutput, TToolDeps>;
  readonly systemPrompt: string;
  readonly promptSha256: string;
  readonly skillSnapshots: readonly SkillSnapshot[];
  readonly toolDeps: TToolDeps;
}
