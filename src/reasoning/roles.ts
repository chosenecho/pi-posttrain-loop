import { join } from "node:path";
import type { RoleSpec } from "../engine/index.js";
import { DEFAULT_PROMPTS_DIR } from "../shared/paths.js";
import { parseReview } from "../shared/schema.js";
import type { Review, ToolStep } from "../shared/types.js";
import type { RuleCheckMetrics } from "./checks.js";

/**
 * Type-safe source-blind context for `cot.writer`:
 * raw source transcripts (`material` / `sourceText`) are structurally absent and cannot be passed.
 */
export interface CotWriterContext {
  readonly history: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
  readonly question: string;
  readonly answer: string;
  readonly toolSteps?: readonly ToolStep[];
  readonly previousReasoning?: string;
  readonly feedback?: string;
}

/**
 * Type-safe source-blind context for `cot.judge`:
 * raw source transcripts are structurally absent.
 */
export interface CotJudgeContext {
  readonly history: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
  readonly question: string;
  readonly answer: string;
  readonly toolSteps?: readonly ToolStep[];
  readonly reasoning: string;
  readonly metrics: RuleCheckMetrics;
}

function serializeToolSteps(toolSteps: readonly ToolStep[] | undefined) {
  if (!toolSteps || toolSteps.length === 0) return undefined;
  return toolSteps.map((s) => ({
    stepNo: s.stepNo,
    toolName: s.toolName,
    arguments: s.arguments,
    toolOutput: s.toolOutput,
  }));
}

export const cotWriterRole: RoleSpec<CotWriterContext, string> = {
  id: "cot.writer",
  prompt: { kind: "file", path: join(DEFAULT_PROMPTS_DIR, "reasoning-writer.md"), label: "reasoning-writer 系统提示词" },
  skillSlots: [
    { name: "reasoning-writer", xmlTag: "reasoning-writer", required: true, policy: "train-only" },
  ],
  buildInput: (ctx) => {
    const serializedToolSteps = serializeToolSteps(ctx.toolSteps);
    return {
      ...(ctx.history.length > 0 ? { history: ctx.history } : {}),
      question: ctx.question,
      ...(serializedToolSteps ? { toolSteps: serializedToolSteps } : {}),
      answer: ctx.answer,
      ...(ctx.previousReasoning !== undefined && ctx.feedback !== undefined
        ? { previousReasoning: ctx.previousReasoning, feedback: ctx.feedback }
        : {}),
    };
  },
  parseOutput: (raw) => raw.trim(),
};

export const cotJudgeRole: RoleSpec<CotJudgeContext, Review> = {
  id: "cot.judge",
  prompt: { kind: "file", path: join(DEFAULT_PROMPTS_DIR, "reasoning-judge.md"), label: "reasoning-judge 系统提示词" },
  skillSlots: [
    { name: "reasoning-judge", xmlTag: "reasoning-judge", required: true, policy: "train-only" },
  ],
  buildInput: (ctx) => {
    const serializedToolSteps = serializeToolSteps(ctx.toolSteps);
    return {
      ...(ctx.history.length > 0 ? { history: ctx.history } : {}),
      question: ctx.question,
      ...(serializedToolSteps ? { toolSteps: serializedToolSteps } : {}),
      answer: ctx.answer,
      reasoning: ctx.reasoning,
      referenceMetrics: {
        charCount: ctx.metrics.charCount,
        answerCharCount: ctx.metrics.answerCharCount,
        maxVerbatimRun: ctx.metrics.maxVerbatimRun,
        ...(ctx.metrics.maxVerbatimRun >= 12
          ? { maxVerbatimSnippet: ctx.metrics.maxVerbatimSnippet }
          : {}),
      },
    };
  },
  parseOutput: (raw) => parseReview(raw),
};
