import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { RoleSpec, ToolRuntimeHooks } from "../engine/index.js";
import { createCallBudget } from "../shared/call-budget.js";
import { DEFAULT_PROMPTS_DIR } from "../shared/paths.js";
import { createQuestionAgentTool, createQuestionnaireAgentTool, createTodoAgentTool } from "../shared/pi-tools.js";
import { nonEmpty, parseFollowup, parseReview } from "../shared/schema.js";
import type {
  FollowupDecision,
  QuestionMode,
  QuestionTaskSpec,
  Review,
  RoleRunner,
  SynthProfile,
  ToolStep,
  TrainingMessage,
} from "../shared/types.js";
import {
  createWebSearchAgentTool,
  type CreateWebSearchToolOptions,
  type WebSearchRunner,
} from "../shared/web-search.js";
import { getSynthProfile } from "./profiles.js";

export interface SynthQuestionContext {
  readonly videoId: string;
  readonly partCount: number;
  readonly maxQuestions: number;
  readonly transcript: string;
}

export interface SynthAnswerContext {
  readonly material: string;
  readonly history: readonly TrainingMessage[];
  readonly question: string;
  readonly previousAnswer?: string;
  readonly feedback?: string;
  /** Caller-owned task metadata used solely for tool assembly; never serialized into model input. */
  readonly questionMode?: QuestionMode;
  readonly taskSpec?: QuestionTaskSpec;
}

export interface SynthAnswerToolDeps {
  readonly profile?: SynthProfile;
  readonly webSearchRunner?: WebSearchRunner;
  readonly enableSearch?: boolean;
  readonly maxSearchCalls?: number;
  readonly searchCount?: number;
  readonly searchContextSize?: CreateWebSearchToolOptions["searchContextSize"];
  readonly maxTodoCalls?: number;
  readonly maxClarifyCalls?: number;
  readonly simulatorRunner?: RoleRunner;
  readonly extraTools?: (ctx: SynthAnswerContext, hooks: ToolRuntimeHooks) => readonly AgentTool[];
}

export interface SynthJudgeContext {
  readonly material: string;
  readonly history: readonly TrainingMessage[];
  readonly question: string;
  readonly answer: string;
  readonly questionMode?: QuestionMode;
  readonly taskSpec?: QuestionTaskSpec;
  readonly toolSteps?: readonly ToolStep[];
}

export interface SynthFollowupContext {
  readonly material: string;
  readonly history: readonly TrainingMessage[];
}

export function resolveSynthToolMounts(
  profileName: SynthProfile | undefined,
  questionMode: QuestionMode | undefined,
): { mountTodo: boolean; mountClarify: boolean } {
  const profile = getSynthProfile(profileName ?? "standard");
  return {
    mountTodo: profile.questionMode === "todo_plan" || questionMode === "todo_plan",
    mountClarify: profile.questionMode === "clarify_question" || questionMode === "clarify_question",
  };
}

export function computeSynthAnswerMaxToolRounds(
  ctx: Pick<SynthAnswerContext, "questionMode">,
  deps: SynthAnswerToolDeps | undefined,
): number {
  if (!deps) return 0;
  const maxSearchCalls = Math.max(1, Math.floor(deps.maxSearchCalls ?? 3));
  const maxTodoCalls = Math.max(1, Math.floor(deps.maxTodoCalls ?? 12));
  const maxClarifyCalls = Math.max(1, Math.floor(deps.maxClarifyCalls ?? 1));
  const { mountTodo, mountClarify } = resolveSynthToolMounts(deps.profile, ctx.questionMode);
  const enableSearch = deps.enableSearch ?? Boolean(deps.webSearchRunner);
  if (!mountTodo && !mountClarify && !(enableSearch && deps.webSearchRunner) && !deps.extraTools) {
    return 0;
  }
  return (mountTodo ? maxTodoCalls : 0) + (mountClarify ? maxClarifyCalls : 0) + maxSearchCalls + 2;
}

export function buildSynthAnswerTools(
  ctx: SynthAnswerContext,
  deps: SynthAnswerToolDeps | undefined,
  hooks: ToolRuntimeHooks,
): AgentTool[] {
  if (!deps) return [];
  const tools: AgentTool[] = [];
  const maxSearchCalls = Math.max(1, Math.floor(deps.maxSearchCalls ?? 3));
  const maxTodoCalls = Math.max(1, Math.floor(deps.maxTodoCalls ?? 12));
  const maxClarifyCalls = Math.max(1, Math.floor(deps.maxClarifyCalls ?? 1));
  const enableSearch = deps.enableSearch ?? Boolean(deps.webSearchRunner);
  const { mountTodo, mountClarify } = resolveSynthToolMounts(deps.profile, ctx.questionMode);

  if (enableSearch && deps.webSearchRunner) {
    tools.push(
      createWebSearchAgentTool(deps.webSearchRunner, {
        maxCalls: maxSearchCalls,
        count: deps.searchCount,
        searchContextSize: deps.searchContextSize,
        onCallStep: hooks.recordCallStep,
        signal: hooks.signal,
      }),
    );
  }
  if (mountTodo) {
    tools.push(createTodoAgentTool({ maxCalls: maxTodoCalls, onCallStep: hooks.recordCallStep, signal: hooks.signal }));
  }
  if (mountClarify) {
    // question and questionnaire consume the same non-refundable allowance.
    const budget = createCallBudget(maxClarifyCalls);
    const simulatorContext = {
      question: ctx.question,
      material: ctx.material,
      hiddenUserPersona: ctx.taskSpec?.hidden_user_persona,
      missingSlots: ctx.taskSpec?.missing_slots,
      runRole: deps.simulatorRunner,
      signal: hooks.signal,
    };
    const toolOptions = {
      maxCalls: maxClarifyCalls,
      budget,
      context: simulatorContext,
      onCallStep: hooks.recordCallStep,
      signal: hooks.signal,
    };
    tools.push(createQuestionAgentTool(toolOptions), createQuestionnaireAgentTool(toolOptions));
  }
  if (deps.extraTools) {
    tools.push(...deps.extraTools(ctx, hooks));
  }
  return tools;
}

export const synthQuestionRole: RoleSpec<SynthQuestionContext, string> = {
  id: "synth.question",
  prompt: { kind: "file", path: join(DEFAULT_PROMPTS_DIR, "question-generator.md"), label: "问题生成系统提示词" },
  skillSlots: [{ name: "question-design", xmlTag: "question-design", required: false, policy: "train-only" }],
  stopAfterToolReceipt: true,
  buildInput: (ctx) => ({
    video_id: ctx.videoId,
    part_count: ctx.partCount,
    max_questions: ctx.maxQuestions,
    transcript: ctx.transcript,
  }),
  parseOutput: (raw) => nonEmpty(raw, "出题回执"),
};

/**
 * Synth answer role: projects only public wire fields (`material`, `history`, `question`, `previousAnswer`, `feedback`)
 * while assembling profile-specific tools (`web_search`, `todo`, `question`/`questionnaire`) directly from typed context.
 */
export const synthAnswerRole: RoleSpec<SynthAnswerContext, string, SynthAnswerToolDeps | undefined> = {
  id: "synth.answer",
  prompt: { kind: "file", path: join(DEFAULT_PROMPTS_DIR, "answer.md"), label: "回答系统提示词" },
  skillSlots: [{ name: "answer-style", xmlTag: "answer-style", required: false, policy: "train-only" }],
  defaultMaxToolRounds: (ctx, deps) => computeSynthAnswerMaxToolRounds(ctx, deps),
  buildInput: (ctx) => ({
    material: ctx.material,
    ...(ctx.history.length > 0 ? { history: [...ctx.history] } : {}),
    question: ctx.question,
    ...(ctx.previousAnswer !== undefined && ctx.feedback !== undefined
      ? { previousAnswer: ctx.previousAnswer, feedback: ctx.feedback }
      : {}),
  }),
  parseOutput: (raw) => nonEmpty(raw, "回答"),
  buildTools: (ctx, deps, hooks) => buildSynthAnswerTools(ctx, deps, hooks),
};

export const synthJudgeRole: RoleSpec<SynthJudgeContext, Review> = {
  id: "synth.judge",
  prompt: { kind: "file", path: join(DEFAULT_PROMPTS_DIR, "judge.md"), label: "质检系统提示词" },
  skillSlots: [{ name: "quality-judge", xmlTag: "judging-skill", required: false, policy: "train-only" }],
  buildInput: (ctx) => ({
    material: ctx.material,
    ...(ctx.history.length > 0 ? { history: [...ctx.history] } : {}),
    question: ctx.question,
    ...(ctx.taskSpec && (ctx.questionMode === "todo_plan" || ctx.questionMode === "clarify_question")
      ? { taskSpec: ctx.taskSpec }
      : {}),
    ...(ctx.toolSteps && ctx.toolSteps.length > 0
      ? {
          toolSteps: ctx.toolSteps.map((s) => ({
            stepNo: s.stepNo,
            toolName: s.toolName,
            arguments: s.arguments,
            toolOutput: s.toolOutput,
          })),
        }
      : {}),
    answer: ctx.answer,
  }),
  parseOutput: (raw) => parseReview(raw),
};

export const synthFollowupRole: RoleSpec<SynthFollowupContext, FollowupDecision> = {
  id: "synth.followup",
  prompt: { kind: "file", path: join(DEFAULT_PROMPTS_DIR, "followup.md"), label: "多轮追问系统提示词" },
  skillSlots: [{ name: "followup-strategy", xmlTag: "followup-strategy", required: false, policy: "train-only" }],
  buildInput: (ctx) => ({
    material: ctx.material,
    history: [...ctx.history],
  }),
  parseOutput: (raw) => parseFollowup(raw),
};
