import { join } from "node:path";
import { DEFAULT_CPT_PROMPTS_DIR } from "../shared/paths.js";
import { defineRole } from "../shared/prompt-loader.js";
import { asObject, nonEmpty, parseJson, parseReview } from "../shared/schema.js";
import type { Review } from "../shared/types.js";
import { stripOuterCodeFence, type RewriteRuleMetrics } from "./rules.js";
import type { CptTier } from "./store/index.js";

export interface CptTierContext {
  readonly title: string;
  readonly uploadDate: string | null;
  readonly charCount: number;
  readonly partCount: number;
  readonly seriesHint: string | null;
  readonly headings: readonly string[];
  readonly contentExcerpt: string;
  /** Decoupled skill injected via user JSON input (never concatenated into systemPrompt). */
  readonly skill?: string;
}

export interface CptTierDecision {
  readonly tier: CptTier;
  readonly series: string | null;
  readonly topics: string[];
  readonly reason: string;
}

export interface CptRewriteContext {
  readonly view: "v1_essay" | "v2_notes";
  readonly title: string;
  readonly series: string | null;
  readonly uploadDate: string | null;
  readonly windowIndex: number;
  readonly totalWindows: number;
  readonly previousContext?: string;
  readonly sourceText: string;
  readonly previousOutput?: string;
  readonly feedback?: string;
  /** Decoupled skill injected via user JSON input (never concatenated into systemPrompt). */
  readonly skill?: string;
}

export interface CptSynthesizeSourceItem {
  readonly title: string;
  readonly series: string | null;
  readonly uploadDate: string | null;
  readonly topics: readonly string[];
  readonly notes: string;
}

export interface CptSynthesizeContext {
  readonly topicKey: string;
  readonly topicTitle: string;
  readonly sources: readonly CptSynthesizeSourceItem[];
  readonly previousOutput?: string;
  readonly feedback?: string;
  /** Decoupled skill injected via user JSON input (never concatenated into systemPrompt). */
  readonly skill?: string;
}

export interface CptJudgeContext {
  readonly view: "v1_essay" | "v2_notes" | "v3_synthesis";
  readonly title: string;
  readonly sourceText: string;
  readonly candidateText: string;
  readonly ruleMetrics: RewriteRuleMetrics;
  /** Decoupled skill injected via user JSON input (never concatenated into systemPrompt). */
  readonly skill?: string;
}

export function parseCptTierDecision(raw: string): CptTierDecision {
  const obj = asObject(parseJson(raw), "CPT 分层结果");
  const { tier, series, topics, reason } = obj;
  if (tier !== "A" && tier !== "B" && tier !== "drop") {
    throw new Error("CPT 分层 tier 必须为 A、B 或 drop");
  }
  if (series !== null && series !== undefined && typeof series !== "string") {
    throw new Error("CPT 分层 series 必须为字符串或 null");
  }
  const normalizedSeries =
    typeof series === "string" && series.trim().length > 0 ? series.trim() : null;

  if (!Array.isArray(topics) || !topics.every((t) => typeof t === "string")) {
    throw new Error("CPT 分层 topics 必须是字符串数组");
  }
  const normalizedTopics = [...new Set(topics.map((t) => t.trim()).filter(Boolean))].slice(0, 6);
  if (tier !== "drop" && normalizedTopics.length === 0) {
    throw new Error(`CPT 分层 ${tier} 档必须提供至少 1 个非空主题标签`);
  }

  return {
    tier,
    series: normalizedSeries,
    topics: tier === "drop" ? [] : normalizedTopics,
    reason: nonEmpty(reason, "CPT 分层 reason"),
  };
}

export const cptTierRole = defineRole<CptTierContext, CptTierDecision>({
  id: "cpt.tier",
  prompt: { kind: "file", path: join(DEFAULT_CPT_PROMPTS_DIR, "tier.md"), label: "cpt.tier 系统提示词" },
  toPayload: (ctx) => ({
    ...(ctx.skill ? { skill: ctx.skill } : {}),
    title: ctx.title,
    ...(ctx.uploadDate ? { uploadDate: ctx.uploadDate } : {}),
    charCount: ctx.charCount,
    partCount: ctx.partCount,
    ...(ctx.seriesHint ? { seriesHint: ctx.seriesHint } : {}),
    ...(ctx.headings.length > 0 ? { headings: ctx.headings.slice(0, 40) } : {}),
    contentExcerpt: ctx.contentExcerpt,
  }),
  parse: (raw) => parseCptTierDecision(raw),
});

export const cptRewriteRole = defineRole<CptRewriteContext, string>({
  id: "cpt.rewrite",
  prompt: { kind: "file", path: join(DEFAULT_CPT_PROMPTS_DIR, "rewrite.md"), label: "cpt.rewrite 系统提示词" },
  toPayload: (ctx) => ({
    ...(ctx.skill ? { skill: ctx.skill } : {}),
    view: ctx.view,
    title: ctx.title,
    ...(ctx.series ? { series: ctx.series } : {}),
    ...(ctx.uploadDate ? { uploadDate: ctx.uploadDate } : {}),
    windowIndex: ctx.windowIndex,
    totalWindows: ctx.totalWindows,
    ...(ctx.previousContext ? { previousContext: ctx.previousContext } : {}),
    sourceText: ctx.sourceText,
    ...(ctx.previousOutput !== undefined && ctx.feedback !== undefined
      ? { previousOutput: ctx.previousOutput, feedback: ctx.feedback }
      : {}),
  }),
  parse: (raw) => nonEmpty(stripOuterCodeFence(raw), "CPT 改写正文"),
});

export const cptSynthesizeRole = defineRole<CptSynthesizeContext, string>({
  id: "cpt.synthesize",
  prompt: { kind: "file", path: join(DEFAULT_CPT_PROMPTS_DIR, "synthesize.md"), label: "cpt.synthesize 系统提示词" },
  toPayload: (ctx) => ({
    ...(ctx.skill ? { skill: ctx.skill } : {}),
    topicKey: ctx.topicKey,
    topicTitle: ctx.topicTitle,
    sources: ctx.sources.map((s) => ({
      title: s.title,
      ...(s.series ? { series: s.series } : {}),
      ...(s.uploadDate ? { uploadDate: s.uploadDate } : {}),
      topics: s.topics,
      notes: s.notes,
    })),
    ...(ctx.previousOutput !== undefined && ctx.feedback !== undefined
      ? { previousOutput: ctx.previousOutput, feedback: ctx.feedback }
      : {}),
  }),
  parse: (raw) => nonEmpty(stripOuterCodeFence(raw), "CPT 跨篇综述正文"),
});

export const cptJudgeRole = defineRole<CptJudgeContext, Review>({
  id: "cpt.judge",
  prompt: { kind: "file", path: join(DEFAULT_CPT_PROMPTS_DIR, "judge.md"), label: "cpt.judge 系统提示词" },
  toPayload: (ctx) => ({
    ...(ctx.skill ? { skill: ctx.skill } : {}),
    view: ctx.view,
    title: ctx.title,
    sourceText: ctx.sourceText,
    candidateText: ctx.candidateText,
    ruleMetrics: ctx.ruleMetrics,
  }),
  parse: (raw) => parseReview(raw),
});
