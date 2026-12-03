import { join } from "node:path";
import { DEFAULT_PROMPTS_DIR } from "../shared/paths.js";
import { defineRole } from "../shared/prompt-loader.js";
import { nonEmpty, parseFollowup, parseReview } from "../shared/schema.js";
import type {
  FollowupDecision,
  QuestionMode,
  QuestionTaskSpec,
  Review,
  ToolStep,
  TrainingMessage,
} from "../shared/types.js";

export interface SftQuestionContext {
  readonly videoId: string;
  readonly partCount: number;
  readonly maxQuestions: number;
  readonly transcript: string;
  /** Optional skill instructions injected as part of user input (decoupled from systemPrompt). */
  readonly skill?: string;
}

export interface SftAnswerContext {
  readonly material: string;
  readonly history: readonly TrainingMessage[];
  readonly question: string;
  readonly previousAnswer?: string;
  readonly feedback?: string;
  /** Optional answer-style skill instructions injected as part of user input. */
  readonly skill?: string;
  /** Caller-owned task metadata for tool assembly; never serialized into model input. */
  readonly questionMode?: QuestionMode;
  readonly taskSpec?: QuestionTaskSpec;
}

export interface SftJudgeContext {
  readonly material: string;
  readonly history: readonly TrainingMessage[];
  readonly question: string;
  readonly answer: string;
  /** Optional judging rubric skill injected as part of user input. */
  readonly skill?: string;
  readonly questionMode?: QuestionMode;
  readonly taskSpec?: QuestionTaskSpec;
  readonly toolSteps?: readonly ToolStep[];
}

export interface SftFollowupContext {
  readonly material: string;
  readonly history: readonly TrainingMessage[];
  /** Optional followup-strategy skill injected as part of user input. */
  readonly skill?: string;
}

export const sftQuestionRole = defineRole<SftQuestionContext, string>({
  id: "sft.question",
  prompt: { kind: "file", path: join(DEFAULT_PROMPTS_DIR, "question-generator.md"), label: "问题生成系统提示词" },
  toPayload: (ctx) => ({
    video_id: ctx.videoId,
    part_count: ctx.partCount,
    max_questions: ctx.maxQuestions,
    transcript: ctx.transcript,
    ...(ctx.skill ? { skill: ctx.skill } : {}),
  }),
  parse: (raw) => nonEmpty(raw, "出题回执"),
});

/**
 * Pure SFT answer role: projects only public wire fields (`material`, `history`,
 * `question`, `previousAnswer`, `feedback`, `skill`); hidden `taskSpec` stays off the wire.
 */
export const sftAnswerRole = defineRole<SftAnswerContext, string>({
  id: "sft.answer",
  prompt: { kind: "file", path: join(DEFAULT_PROMPTS_DIR, "answer.md"), label: "回答系统提示词" },
  toPayload: (ctx) => ({
    material: ctx.material,
    ...(ctx.history.length > 0 ? { history: [...ctx.history] } : {}),
    question: ctx.question,
    ...(ctx.previousAnswer !== undefined && ctx.feedback !== undefined
      ? { previousAnswer: ctx.previousAnswer, feedback: ctx.feedback }
      : {}),
    ...(ctx.skill ? { skill: ctx.skill } : {}),
  }),
  parse: (raw) => nonEmpty(raw, "回答"),
});

export const sftJudgeRole = defineRole<SftJudgeContext, Review>({
  id: "sft.judge",
  prompt: { kind: "file", path: join(DEFAULT_PROMPTS_DIR, "judge.md"), label: "质检系统提示词" },
  toPayload: (ctx) => ({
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
    ...(ctx.skill ? { skill: ctx.skill } : {}),
  }),
  parse: (raw) => parseReview(raw),
});

export const sftFollowupRole = defineRole<SftFollowupContext, FollowupDecision>({
  id: "sft.followup",
  prompt: { kind: "file", path: join(DEFAULT_PROMPTS_DIR, "followup.md"), label: "多轮追问系统提示词" },
  toPayload: (ctx) => ({
    material: ctx.material,
    history: [...ctx.history],
    ...(ctx.skill ? { skill: ctx.skill } : {}),
  }),
  parse: (raw) => parseFollowup(raw),
});
