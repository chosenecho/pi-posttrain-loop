import { join } from "node:path";
import { DEFAULT_DPO_PROMPTS_DIR } from "../shared/paths.js";
import { defineRole } from "../shared/prompt-loader.js";
import { asObject, nonEmpty, parseJson } from "../shared/schema.js";
import type { SftProfile } from "../shared/types.js";
import type { DpoHistoryTurn, DpoPairWinner } from "./store/index.js";

export interface DpoScreenContext {
  readonly sourceProfile: SftProfile;
  readonly history: readonly DpoHistoryTurn[];
  readonly question: string;
  readonly materialExcerpt: string;
  readonly goldAnswer: string;
  /** Stripped final answer ONLY (never include `<think>`). */
  readonly candidateAnswer: string;
  readonly ruleIssues: readonly string[];
  /** Decoupled skill injected via user JSON input. */
  readonly skill?: string;
}

export interface DpoScreenDecision {
  readonly hedging: boolean;
  readonly aiTone: 0 | 1 | 2;
  readonly stanceOk: boolean;
  readonly hallucinated: boolean;
  readonly score: number;
  readonly reason: string;
}

export interface DpoPairwiseContext {
  readonly sourceProfile: SftProfile;
  readonly history: readonly DpoHistoryTurn[];
  readonly question: string;
  readonly materialExcerpt: string;
  readonly goldAnswer: string;
  /** Stripped final answer A ONLY (never include `<think>`). */
  readonly answerA: string;
  /** Stripped final answer B ONLY (never include `<think>`). */
  readonly answerB: string;
  /** Decoupled skill injected via user JSON input. */
  readonly skill?: string;
}

export type DpoPairwiseMargin = "clear_win" | "slight_win" | "tie";

export interface DpoPairwiseDecision {
  readonly winner: DpoPairWinner;
  readonly margin: DpoPairwiseMargin;
  readonly reason: string;
}

export function parseDpoScreenDecision(raw: string): DpoScreenDecision {
  const obj = asObject(parseJson(raw), "DPO 单点筛选结果");
  if (typeof obj.hedging !== "boolean") {
    throw new Error("DPO 单点筛选 hedging 必须为布尔值");
  }
  if (obj.aiTone !== 0 && obj.aiTone !== 1 && obj.aiTone !== 2) {
    throw new Error("DPO 单点筛选 aiTone 必须为 0、1 或 2");
  }
  if (typeof obj.stanceOk !== "boolean") {
    throw new Error("DPO 单点筛选 stanceOk 必须为布尔值");
  }
  if (typeof obj.hallucinated !== "boolean") {
    throw new Error("DPO 单点筛选 hallucinated 必须为布尔值");
  }
  if (typeof obj.score !== "number" || !Number.isFinite(obj.score)) {
    throw new Error("DPO 单点筛选 score 必须为数字");
  }
  const clampedScore = Number(Math.max(0, Math.min(100, obj.score)).toFixed(2));
  return {
    hedging: obj.hedging,
    aiTone: obj.aiTone,
    stanceOk: obj.stanceOk,
    hallucinated: obj.hallucinated,
    score: clampedScore,
    reason: nonEmpty(obj.reason, "DPO 单点筛选 reason"),
  };
}

export function parseDpoPairwiseDecision(raw: string): DpoPairwiseDecision {
  const obj = asObject(parseJson(raw), "DPO Pairwise 裁判结果");
  const winner = obj.winner;
  if (winner !== "A" && winner !== "B" && winner !== "tie") {
    throw new Error("DPO Pairwise winner 必须为 A、B 或 tie");
  }
  const margin = obj.margin;
  if (margin !== "clear_win" && margin !== "slight_win" && margin !== "tie") {
    throw new Error("DPO Pairwise margin 必须为 clear_win、slight_win 或 tie");
  }
  if (winner === "tie" && margin !== "tie") {
    return {
      winner: "tie",
      margin: "tie",
      reason: nonEmpty(obj.reason, "DPO Pairwise reason"),
    };
  }
  return {
    winner,
    margin,
    reason: nonEmpty(obj.reason, "DPO Pairwise reason"),
  };
}

export const dpoScreenRole = defineRole<DpoScreenContext, DpoScreenDecision>({
  id: "dpo.screen",
  prompt: { kind: "file", path: join(DEFAULT_DPO_PROMPTS_DIR, "screen.md"), label: "dpo.screen 系统提示词" },
  toPayload: (ctx) => ({
    ...(ctx.skill ? { skill: ctx.skill } : {}),
    sourceProfile: ctx.sourceProfile,
    ...(ctx.history.length > 0 ? { history: ctx.history } : {}),
    question: ctx.question,
    ...(ctx.materialExcerpt ? { materialExcerpt: ctx.materialExcerpt } : {}),
    ...(ctx.goldAnswer ? { referenceAnchor: ctx.goldAnswer } : {}),
    candidateAnswer: ctx.candidateAnswer,
    ruleIssues: ctx.ruleIssues,
  }),
  parse: (raw) => parseDpoScreenDecision(raw),
});

export const dpoPairwiseRole = defineRole<DpoPairwiseContext, DpoPairwiseDecision>({
  id: "dpo.pairwise",
  prompt: { kind: "file", path: join(DEFAULT_DPO_PROMPTS_DIR, "pairwise.md"), label: "dpo.pairwise 系统提示词" },
  toPayload: (ctx) => ({
    ...(ctx.skill ? { skill: ctx.skill } : {}),
    sourceProfile: ctx.sourceProfile,
    ...(ctx.history.length > 0 ? { history: ctx.history } : {}),
    question: ctx.question,
    ...(ctx.materialExcerpt ? { materialExcerpt: ctx.materialExcerpt } : {}),
    ...(ctx.goldAnswer ? { referenceAnchor: ctx.goldAnswer } : {}),
    answerA: ctx.answerA,
    answerB: ctx.answerB,
  }),
  parse: (raw) => parseDpoPairwiseDecision(raw),
});
