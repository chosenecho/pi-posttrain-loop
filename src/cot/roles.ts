import { join } from "node:path";
import { DEFAULT_PROMPTS_DIR } from "../shared/paths.js";
import { defineRole } from "../shared/prompt-loader.js";
import { parseReview } from "../shared/schema.js";
import type { Review, ToolStep } from "../shared/types.js";
import type { RuleCheckMetrics } from "./checks.js";

/**
 * Type-safe source-blind input for `cot.writer`:
 * raw source transcripts (`material` / `sourceText`) are structurally absent and cannot be passed.
 */
export interface CotWriterContext {
  readonly history: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
  readonly question: string;
  readonly answer: string;
  readonly toolSteps?: readonly ToolStep[];
  readonly previousReasoning?: string;
  readonly feedback?: string;
  /** Optional skill instructions injected via user input (decoupled from systemPrompt). */
  readonly skill?: string;
}

/**
 * Type-safe source-blind input for `cot.judge`:
 * raw source transcripts are structurally absent.
 */
export interface CotJudgeContext {
  readonly history: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
  readonly question: string;
  readonly answer: string;
  readonly toolSteps?: readonly ToolStep[];
  readonly reasoning: string;
  readonly metrics: RuleCheckMetrics;
  /** Optional skill instructions injected via user input (decoupled from systemPrompt). */
  readonly skill?: string;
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

export const cotWriterRole = defineRole<CotWriterContext, string>({
  id: "cot.writer",
  prompt: { kind: "file", path: join(DEFAULT_PROMPTS_DIR, "cot-writer.md"), label: "cot-writer 系统提示词" },
  toPayload: (ctx) => {
    const serializedToolSteps = serializeToolSteps(ctx.toolSteps);
    return {
      ...(ctx.history.length > 0 ? { history: ctx.history } : {}),
      question: ctx.question,
      ...(serializedToolSteps ? { toolSteps: serializedToolSteps } : {}),
      answer: ctx.answer,
      ...(ctx.previousReasoning !== undefined && ctx.feedback !== undefined
        ? { previousReasoning: ctx.previousReasoning, feedback: ctx.feedback }
        : {}),
      ...(ctx.skill ? { skill: ctx.skill } : {}),
    };
  },
  parse: (raw) => raw.trim(),
});

export const cotJudgeRole = defineRole<CotJudgeContext, Review>({
  id: "cot.judge",
  prompt: { kind: "file", path: join(DEFAULT_PROMPTS_DIR, "cot-judge.md"), label: "cot-judge 系统提示词" },
  toPayload: (ctx) => {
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
      ...(ctx.skill ? { skill: ctx.skill } : {}),
    };
  },
  parse: (raw) => parseReview(raw),
});
