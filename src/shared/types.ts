export interface Material {
  id: string;
  text: string;
}

export type DatasetSplit = "train" | "test" | "dpo";
export type SplitAssignMethod = "backfill" | "hash" | "manual";
export type DedupPolicy = "latest" | "earliest" | "error";

export type SynthProfile =
  | "standard"
  | "short"
  | "medium"
  | "long"
  | "xlong"
  | "trap"
  | "search"
  | "todo"
  | "clarify";

export const ALL_SYNTH_PROFILES = [
  "standard",
  "short",
  "medium",
  "long",
  "xlong",
  "trap",
  "search",
  "todo",
  "clarify",
] as const;

/** The Skill-driven length/type profiles run per video so train distribution emerges naturally. */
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

export type QuestionMode = "direct" | "todo_plan" | "clarify_question";

export interface QuestionTaskSpec {
  difficulty?: "easy" | "medium" | "hard";
  profile?: SynthProfile;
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

export type SystemPrompts = Record<Role, string>;

export interface RoleRequest {
  role: DialogueRole | EvalRole | (string & {});
  /** Optional canonical namespaced engine role ID (e.g. "synth.judge", "eval.probe_writer") for per-role execution config. */
  roleId?: string;
  systemPrompt: string;
  input: Record<string, unknown>;
  /** Runtime cancellation metadata; never part of model input or persisted configuration. */
  signal?: AbortSignal;
  /** Synchronous runtime audit sink; never serialized into the model input. */
  onToolAttempt?: (attempt: Readonly<ToolAttempt>) => void;
}

export type RoleRunner = (request: RoleRequest) => Promise<string>;

export type FollowupDecision =
  | { action: "followup"; user: string }
  | { action: "stop" };

export interface Skill {
  status: "placeholder" | "ready";
  body: string;
  sha256: string;
}

export type Rubric = Skill;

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

export interface SearchAnswerResult {
  answer: string;
  /** Native upstream reasoning text when returned by the provider. */
  reasoningText?: string;
  /** Successful training projection only; audit failures never become training tool steps. */
  toolSteps: ToolStep[];
  toolAttempts?: ToolAttempt[];
}

export type SearchAnswerRunner = (request: RoleRequest) => Promise<SearchAnswerResult>;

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

export interface VideoUnit {
  videoId: string;
  sourceGroup: string;
  partPaths: string[];
  sourcePath: string;
}
