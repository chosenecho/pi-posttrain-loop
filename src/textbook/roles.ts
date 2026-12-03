import { join } from "node:path";
import { DEFAULT_TEXTBOOK_PROMPTS_DIR } from "../shared/paths.js";
import { defineRole } from "../shared/prompt-loader.js";
import { asObject, nonEmpty, parseJson, parseReview } from "../shared/schema.js";
import type { Review } from "../shared/types.js";
import type { LedgerEntry } from "./ledger.js";

export type TextbookRole = "scenario" | "plan" | "solve" | "judge" | "followup";
export type TextbookScope = "single" | "cross";

export interface TextbookChapterEvidence {
  readonly index: number;
  readonly title: string;
  readonly summary: string;
}

export interface TextbookPrecedingChapter {
  readonly index: number;
  readonly title: string;
  readonly excerpt: string;
}

export interface TextbookEvidence {
  readonly bookTitle: string;
  readonly scope: TextbookScope;
  readonly chapters: readonly TextbookChapterEvidence[];
  readonly precedingContext?: readonly TextbookPrecedingChapter[];
}

export interface TextbookGrounding {
  readonly chapterIndex: number;
  readonly principle: string;
}

export interface TextbookMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface TextbookReview extends Review {
  readonly quantitative: boolean;
  readonly groundedChapters: number[];
  readonly repair: "prose" | "calculation";
  readonly resultIds: string[];
}

export type TextbookScenarioOutput =
  | { readonly action: "skip" }
  | {
    readonly action: "question";
    readonly question: string;
    readonly quantitative: boolean;
    readonly grounding: TextbookGrounding[];
  };

export type TextbookFollowupOutput =
  | { readonly action: "stop" }
  | { readonly action: "followup"; readonly user: string; readonly quantitative: boolean };

function requireBool(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`TEXTBOOK ${field} must be boolean`);
  return value;
}

export function parseTextbookJudgeReview(raw: string): TextbookReview {
  const review = parseReview(raw);
  const fields = asObject(parseJson(raw), "TEXTBOOK judge");
  if (!Array.isArray(fields.groundedChapters) || !fields.groundedChapters.every(Number.isSafeInteger)) {
    throw new Error("TEXTBOOK judge groundedChapters must contain chapter indexes");
  }
  const repair = fields.repair ?? "prose";
  if (repair !== "prose" && repair !== "calculation") {
    throw new Error("Invalid TEXTBOOK repair kind");
  }
  const resultIds = fields.resultIds ?? [];
  if (!Array.isArray(resultIds) || !resultIds.every((id) => typeof id === "string")) {
    throw new Error("Invalid TEXTBOOK resultIds");
  }
  return {
    ...review,
    quantitative: requireBool(fields.quantitative, "judge.quantitative"),
    groundedChapters: fields.groundedChapters,
    repair,
    resultIds,
  };
}

export function applyTextbookAnswerTemplate(text: string, previous?: string): string {
  if (previous !== undefined) {
    const fields = asObject(parseJson(text), "TEXTBOOK patch");
    if (!Array.isArray(fields.edits) || fields.edits.length > 8) {
      throw new Error("TEXTBOOK revision requires at most eight local edits");
    }
    let result = previous;
    for (const item of fields.edits) {
      const edit = asObject(item, "TEXTBOOK edit");
      const before = nonEmpty(edit.before, "TEXTBOOK edit.before");
      if (typeof edit.after !== "string" || !result.includes(before) || result.indexOf(before) !== result.lastIndexOf(before)) {
        throw new Error("TEXTBOOK local edit must match one exact unique fragment");
      }
      result = result.replace(before, () => edit.after as string);
    }
    return nonEmpty(result, "TEXTBOOK patched answer");
  }
  return text.trim().startsWith("{")
    ? nonEmpty(asObject(parseJson(text), "TEXTBOOK answer").answer, "TEXTBOOK answer")
    : nonEmpty(text, "TEXTBOOK answer");
}

export interface TextbookScenarioContext {
  readonly evidence: TextbookEvidence;
  readonly bookIndex?: ReadonlyArray<{ index: number; title: string }>;
  readonly seed?: string;
}

export interface TextbookPlanContext {
  readonly evidence: TextbookEvidence;
  readonly turn: number;
  readonly attempt: number;
  readonly grounding: readonly TextbookGrounding[];
  readonly history: readonly TextbookMessage[];
  readonly question: string;
  readonly previousPlan?: unknown;
  readonly verifiedLedger: readonly LedgerEntry[];
  readonly revision: Record<string, unknown>;
}

export interface TextbookSolveContext {
  readonly evidence: TextbookEvidence;
  readonly turn: number;
  readonly attempt: number;
  readonly grounding: readonly TextbookGrounding[];
  readonly history: readonly TextbookMessage[];
  readonly question: string;
  readonly quantitative: boolean;
  readonly verifiedLedger: readonly LedgerEntry[];
  readonly plan: unknown;
  readonly revision: Record<string, unknown>;
}

export interface TextbookJudgeContext {
  readonly evidence: TextbookEvidence;
  readonly turn: number;
  readonly attempt: number;
  readonly grounding: readonly TextbookGrounding[];
  readonly history: readonly TextbookMessage[];
  readonly question: string;
  readonly answer: string;
  readonly verifiedLedger: readonly LedgerEntry[];
  readonly plan: unknown;
}

export interface TextbookFollowupContext {
  readonly evidence: TextbookEvidence;
  readonly history: readonly TextbookMessage[];
}

export const textbookScenarioRole = defineRole<TextbookScenarioContext, TextbookScenarioOutput>({
  id: "textbook.scenario",
  prompt: { kind: "file", path: join(DEFAULT_TEXTBOOK_PROMPTS_DIR, "scenario.md"), label: "TEXTBOOK scenario 系统提示词" },
  toPayload: (ctx) => ({
    role: "scenario",
    ...ctx.evidence,
    ...(ctx.bookIndex ? { bookIndex: ctx.bookIndex } : {}),
    ...(ctx.seed ? { seed: ctx.seed } : {}),
  }),
  parse: (raw) => {
    const fields = asObject(parseJson(raw), "TEXTBOOK scenario");
    if (fields.action === "skip") return { action: "skip" };
    const question = nonEmpty(fields.question, "TEXTBOOK question");
    const quantitative = requireBool(fields.quantitative, "scenario.quantitative");
    if (!Array.isArray(fields.grounding)) throw new Error("TEXTBOOK scenario grounding must be a list");
    const grounding: TextbookGrounding[] = fields.grounding.map((item) => {
      const source = asObject(item, "TEXTBOOK grounding");
      if (typeof source.chapterIndex !== "number" || !Number.isSafeInteger(source.chapterIndex)) {
        throw new Error("Invalid TEXTBOOK chapterIndex");
      }
      return {
        chapterIndex: source.chapterIndex,
        principle: nonEmpty(source.principle, "TEXTBOOK grounding principle"),
      };
    });
    return { action: "question", question, quantitative, grounding };
  },
});

export const textbookPlanRole = defineRole<TextbookPlanContext, Record<string, unknown>>({
  id: "textbook.plan",
  prompt: { kind: "file", path: join(DEFAULT_TEXTBOOK_PROMPTS_DIR, "plan.md"), label: "TEXTBOOK plan 系统提示词" },
  toPayload: (ctx) => ({
    role: "plan",
    ...ctx.evidence,
    turn: ctx.turn,
    attempt: ctx.attempt,
    grounding: ctx.grounding,
    history: ctx.history,
    question: ctx.question,
    ...ctx.revision,
    previousPlan: ctx.previousPlan,
    verifiedLedger: ctx.verifiedLedger,
  }),
  parse: (raw) => asObject(parseJson(raw), "TEXTBOOK plan"),
});

export const textbookSolveRole = defineRole<TextbookSolveContext, string>({
  id: "textbook.solve",
  prompt: { kind: "file", path: join(DEFAULT_TEXTBOOK_PROMPTS_DIR, "solve.md"), label: "TEXTBOOK solve 系统提示词" },
  toPayload: (ctx) => ({
    role: "solve",
    ...ctx.evidence,
    turn: ctx.turn,
    attempt: ctx.attempt,
    grounding: ctx.grounding,
    history: ctx.history,
    question: ctx.question,
    quantitative: ctx.quantitative,
    verifiedLedger: ctx.verifiedLedger,
    plan: ctx.plan,
    ...ctx.revision,
  }),
  parse: (raw, ctx) =>
    applyTextbookAnswerTemplate(raw, typeof ctx.revision.previousAnswer === "string" ? ctx.revision.previousAnswer : undefined),
});

export const textbookJudgeRole = defineRole<TextbookJudgeContext, TextbookReview>({
  id: "textbook.judge",
  prompt: { kind: "file", path: join(DEFAULT_TEXTBOOK_PROMPTS_DIR, "judge.md"), label: "TEXTBOOK judge 系统提示词" },
  toPayload: (ctx) => ({
    role: "judge",
    ...ctx.evidence,
    turn: ctx.turn,
    attempt: ctx.attempt,
    grounding: ctx.grounding,
    history: ctx.history,
    question: ctx.question,
    answer: ctx.answer,
    verifiedLedger: ctx.verifiedLedger,
    plan: ctx.plan,
  }),
  parse: (raw) => parseTextbookJudgeReview(raw),
});

export const textbookFollowupRole = defineRole<TextbookFollowupContext, TextbookFollowupOutput>({
  id: "textbook.followup",
  prompt: { kind: "file", path: join(DEFAULT_TEXTBOOK_PROMPTS_DIR, "followup.md"), label: "TEXTBOOK followup 系统提示词" },
  toPayload: (ctx) => ({
    role: "followup",
    ...ctx.evidence,
    history: ctx.history,
  }),
  parse: (raw) => {
    const fields = asObject(parseJson(raw), "TEXTBOOK followup");
    if (fields.action === "stop") return { action: "stop" };
    if (fields.action !== "followup") throw new Error("Invalid TEXTBOOK followup action");
    return {
      action: "followup",
      user: nonEmpty(fields.user, "TEXTBOOK followup user"),
      quantitative: requireBool(fields.quantitative, "followup.quantitative"),
    };
  },
});
