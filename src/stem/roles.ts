import { join } from "node:path";
import { assembleRole, type CompiledRole, type RoleSpec } from "../engine/index.js";
import { DEFAULT_STEM_PROMPTS_DIR } from "../shared/paths.js";
import { asObject, nonEmpty, parseJson, parseReview } from "../shared/schema.js";
import type { Review } from "../shared/types.js";
import type { LedgerEntry } from "./ledger.js";

export type StemRole = "scenario" | "plan" | "solve" | "judge" | "followup";
export type StemScope = "single" | "cross";

export interface StemChapterEvidence {
  readonly index: number;
  readonly title: string;
  readonly summary: string;
}

export interface StemPrecedingChapter {
  readonly index: number;
  readonly title: string;
  readonly excerpt: string;
}

export interface StemEvidence {
  readonly bookTitle: string;
  readonly scope: StemScope;
  readonly chapters: readonly StemChapterEvidence[];
  readonly precedingContext?: readonly StemPrecedingChapter[];
}

export interface StemGrounding {
  readonly chapterIndex: number;
  readonly principle: string;
}

export interface StemMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface StemReview extends Review {
  readonly quantitative: boolean;
  readonly groundedChapters: number[];
  readonly repair: "prose" | "calculation";
  readonly resultIds: string[];
}

export type StemScenarioOutput =
  | { readonly action: "skip" }
  | {
    readonly action: "question";
    readonly question: string;
    readonly quantitative: boolean;
    readonly grounding: StemGrounding[];
  };

export type StemFollowupOutput =
  | { readonly action: "stop" }
  | { readonly action: "followup"; readonly user: string; readonly quantitative: boolean };

function requireBool(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`STEM ${field} must be boolean`);
  return value;
}

export function parseStemJudgeReview(raw: string): StemReview {
  const review = parseReview(raw);
  const fields = asObject(parseJson(raw), "STEM judge");
  if (!Array.isArray(fields.groundedChapters) || !fields.groundedChapters.every(Number.isSafeInteger)) {
    throw new Error("STEM judge groundedChapters must contain chapter indexes");
  }
  const repair = fields.repair ?? "prose";
  if (repair !== "prose" && repair !== "calculation") {
    throw new Error("Invalid STEM repair kind");
  }
  const resultIds = fields.resultIds ?? [];
  if (!Array.isArray(resultIds) || !resultIds.every((id) => typeof id === "string")) {
    throw new Error("Invalid STEM resultIds");
  }
  return {
    ...review,
    quantitative: requireBool(fields.quantitative, "judge.quantitative"),
    groundedChapters: fields.groundedChapters,
    repair,
    resultIds,
  };
}

export function applyStemAnswerTemplate(text: string, previous?: string): string {
  if (previous !== undefined) {
    const fields = asObject(parseJson(text), "STEM patch");
    if (!Array.isArray(fields.edits) || fields.edits.length > 8) {
      throw new Error("STEM revision requires at most eight local edits");
    }
    let result = previous;
    for (const item of fields.edits) {
      const edit = asObject(item, "STEM edit");
      const before = nonEmpty(edit.before, "STEM edit.before");
      if (typeof edit.after !== "string" || !result.includes(before) || result.indexOf(before) !== result.lastIndexOf(before)) {
        throw new Error("STEM local edit must match one exact unique fragment");
      }
      result = result.replace(before, () => edit.after as string);
    }
    return nonEmpty(result, "STEM patched answer");
  }
  return text.trim().startsWith("{")
    ? nonEmpty(asObject(parseJson(text), "STEM answer").answer, "STEM answer")
    : nonEmpty(text, "STEM answer");
}

export interface StemScenarioContext {
  readonly evidence: StemEvidence;
  readonly bookIndex?: ReadonlyArray<{ index: number; title: string }>;
  readonly seed?: string;
}

export interface StemPlanContext {
  readonly evidence: StemEvidence;
  readonly turn: number;
  readonly attempt: number;
  readonly grounding: readonly StemGrounding[];
  readonly history: readonly StemMessage[];
  readonly question: string;
  readonly previousPlan?: unknown;
  readonly verifiedLedger: readonly LedgerEntry[];
  readonly revision: Record<string, unknown>;
}

export interface StemSolveContext {
  readonly evidence: StemEvidence;
  readonly turn: number;
  readonly attempt: number;
  readonly grounding: readonly StemGrounding[];
  readonly history: readonly StemMessage[];
  readonly question: string;
  readonly quantitative: boolean;
  readonly verifiedLedger: readonly LedgerEntry[];
  readonly plan: unknown;
  readonly revision: Record<string, unknown>;
}

export interface StemJudgeContext {
  readonly evidence: StemEvidence;
  readonly turn: number;
  readonly attempt: number;
  readonly grounding: readonly StemGrounding[];
  readonly history: readonly StemMessage[];
  readonly question: string;
  readonly answer: string;
  readonly verifiedLedger: readonly LedgerEntry[];
  readonly plan: unknown;
}

export interface StemFollowupContext {
  readonly evidence: StemEvidence;
  readonly history: readonly StemMessage[];
}

export const stemScenarioRole: RoleSpec<StemScenarioContext, StemScenarioOutput> = {
  id: "stem.scenario",
  prompt: { kind: "file", path: join(DEFAULT_STEM_PROMPTS_DIR, "scenario.md"), label: "STEM scenario 系统提示词" },
  buildInput: (ctx) => ({
    role: "scenario",
    ...ctx.evidence,
    ...(ctx.bookIndex ? { bookIndex: ctx.bookIndex } : {}),
    ...(ctx.seed ? { seed: ctx.seed } : {}),
  }),
  parseOutput: (raw) => {
    const fields = asObject(parseJson(raw), "STEM scenario");
    if (fields.action === "skip") return { action: "skip" };
    const question = nonEmpty(fields.question, "STEM question");
    const quantitative = requireBool(fields.quantitative, "scenario.quantitative");
    if (!Array.isArray(fields.grounding)) throw new Error("STEM scenario grounding must be a list");
    const grounding: StemGrounding[] = fields.grounding.map((item) => {
      const source = asObject(item, "STEM grounding");
      if (typeof source.chapterIndex !== "number" || !Number.isSafeInteger(source.chapterIndex)) {
        throw new Error("Invalid STEM chapterIndex");
      }
      return {
        chapterIndex: source.chapterIndex,
        principle: nonEmpty(source.principle, "STEM grounding principle"),
      };
    });
    return { action: "question", question, quantitative, grounding };
  },
};

export const stemPlanRole: RoleSpec<StemPlanContext, Record<string, unknown>> = {
  id: "stem.plan",
  prompt: { kind: "file", path: join(DEFAULT_STEM_PROMPTS_DIR, "plan.md"), label: "STEM plan 系统提示词" },
  buildInput: (ctx) => ({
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
  parseOutput: (raw) => asObject(parseJson(raw), "STEM plan"),
};

export const stemSolveRole: RoleSpec<StemSolveContext, string> = {
  id: "stem.solve",
  prompt: { kind: "file", path: join(DEFAULT_STEM_PROMPTS_DIR, "solve.md"), label: "STEM solve 系统提示词" },
  buildInput: (ctx) => ({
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
  parseOutput: (raw, ctx) =>
    applyStemAnswerTemplate(raw, typeof ctx.revision.previousAnswer === "string" ? ctx.revision.previousAnswer : undefined),
};

export const stemJudgeRole: RoleSpec<StemJudgeContext, StemReview> = {
  id: "stem.judge",
  prompt: { kind: "file", path: join(DEFAULT_STEM_PROMPTS_DIR, "judge.md"), label: "STEM judge 系统提示词" },
  buildInput: (ctx) => ({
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
  parseOutput: (raw) => parseStemJudgeReview(raw),
};

export const stemFollowupRole: RoleSpec<StemFollowupContext, StemFollowupOutput> = {
  id: "stem.followup",
  prompt: { kind: "file", path: join(DEFAULT_STEM_PROMPTS_DIR, "followup.md"), label: "STEM followup 系统提示词" },
  buildInput: (ctx) => ({
    role: "followup",
    ...ctx.evidence,
    history: ctx.history,
  }),
  parseOutput: (raw) => {
    const fields = asObject(parseJson(raw), "STEM followup");
    if (fields.action === "stop") return { action: "stop" };
    if (fields.action !== "followup") throw new Error("Invalid STEM followup action");
    return {
      action: "followup",
      user: nonEmpty(fields.user, "STEM followup user"),
      quantitative: requireBool(fields.quantitative, "followup.quantitative"),
    };
  },
};

export interface CompiledStemRoles {
  readonly scenario: CompiledRole<StemScenarioContext, StemScenarioOutput>;
  readonly plan: CompiledRole<StemPlanContext, Record<string, unknown>>;
  readonly solve: CompiledRole<StemSolveContext, string>;
  readonly judge: CompiledRole<StemJudgeContext, StemReview>;
  readonly followup: CompiledRole<StemFollowupContext, StemFollowupOutput>;
}

export async function assembleStemRoles(promptsDir = DEFAULT_STEM_PROMPTS_DIR): Promise<CompiledStemRoles> {
  const [scenario, plan, solve, judge, followup] = await Promise.all([
    assembleRole(stemScenarioRole, {
      promptOverride: { kind: "file", path: join(promptsDir, "scenario.md"), label: "STEM scenario 系统提示词" },
    }),
    assembleRole(stemPlanRole, {
      promptOverride: { kind: "file", path: join(promptsDir, "plan.md"), label: "STEM plan 系统提示词" },
    }),
    assembleRole(stemSolveRole, {
      promptOverride: { kind: "file", path: join(promptsDir, "solve.md"), label: "STEM solve 系统提示词" },
    }),
    assembleRole(stemJudgeRole, {
      promptOverride: { kind: "file", path: join(promptsDir, "judge.md"), label: "STEM judge 系统提示词" },
    }),
    assembleRole(stemFollowupRole, {
      promptOverride: { kind: "file", path: join(promptsDir, "followup.md"), label: "STEM followup 系统提示词" },
    }),
  ]);
  return { scenario, plan, solve, judge, followup };
}
