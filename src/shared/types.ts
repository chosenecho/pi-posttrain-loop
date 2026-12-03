export type DedupPolicy = "latest" | "earliest" | "error";

export type SftProfile =
  | "short"
  | "medium"
  | "long"
  | "xlong"
  | "trap"
  | "search"
  | "todo"
  | "clarify";

/** The 8 Skill-driven length/type/tool profiles run per video so train distribution emerges naturally. */
export const TRAIN_SUITE_PROFILES = [
  "short",
  "medium",
  "long",
  "xlong",
  "trap",
  "search",
  "todo",
  "clarify",
] as const;

export const ALL_SFT_PROFILES = TRAIN_SUITE_PROFILES;

export const DEFAULT_SFT_PROFILE: SftProfile = "medium";

export type QuestionMode = "direct" | "todo_plan" | "clarify_question";

export interface QuestionTaskSpec {
  difficulty?: "easy" | "medium" | "hard";
  profile?: SftProfile;
  /** Expected logical sub-phases for `todo_plan` questions (visible only to Judge). */
  expected_phases?: string[];
  /** Missing slots intentionally stripped from `clarify_question` questions (visible to Judge & User Simulator). */
  missing_slots?: string[];
  /** Hidden true user background/constraints for `clarify_question` questions (visible to Judge & User Simulator, hidden from Answer Agent). */
  hidden_user_persona?: string;
}

export type Role = "question" | "answer" | "judge";
export type DialogueRole = Role | "followup";

/** Roles used only by the isolated test-set probe pipeline (src/eval/*). */
export type EvalRole =
  | "probe_writer"
  | "probe_critic"
  | "reference"
  | "verifier"
  | "adversary"
  | "bare_answer"
  | "eval_grader"
  | "candidate";

export type FollowupDecision =
  | { action: "followup"; user: string }
  | { action: "stop" };

export interface Skill {
  status: "placeholder" | "ready";
  body: string;
  sha256: string;
}

export interface SkillSnapshot {
  name: string;
  path?: string;
  status: Skill["status"];
  body: string;
  sha256: string;
}

export interface Review {
  decision: "pass" | "revise" | "drop";
  issues: string[];
  feedback: string;
}

export interface ToolStep {
  stepNo: number;
  toolName: string;
  arguments: Record<string, unknown>;
  toolOutput: string;
  preCallThought?: string | null;
}

export interface ToolAttempt {
  attemptId: string;
  batchId: number;
  toolCallId: string;
  sourceIndex: number;
  toolName: string;
  arguments: Record<string, unknown>;
  status: "attempted" | "succeeded" | "failed" | "limit_reached" | "cancelled" | "invalid_arguments";
  durationMs?: number;
  errorCode?: string;
  preCallThought?: string;
}

export interface ToolFunctionDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolDefinition {
  type: "function";
  function: ToolFunctionDefinition;
}

export interface TrainingToolCall {
  id?: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface TrainingMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: TrainingToolCall[];
  reasoning_content?: string;
}

export interface TrainingSampleLine {
  tools?: ToolDefinition[];
  messages: TrainingMessage[];
}

export interface ResultSample {
  questionId: number;
  materialId: number;
  attempts: number;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
}

export interface OutcomeSummary {
  questionId: number;
  question: string;
  status: "pending" | "running" | "pass" | "drop" | "exhausted" | "error" | "interrupted";
  attempts: number;
  review?: Review;
  error?: string;
}
