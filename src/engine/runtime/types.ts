import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolAttempt, ToolStep } from "../../shared/types.js";

export type ThinkingLevel = "off" | "low" | "medium" | "high" | "max";

export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "low", "medium", "high", "max"];

export interface EndpointConfig {
  readonly baseUrl: string;
  readonly modelId: string;
  readonly apiKey: string;
  readonly contextWindow: number;
  readonly minIntervalMs?: number;
}

export interface ExecutionProfile {
  readonly endpoint: EndpointConfig;
  readonly thinkingLevel: ThinkingLevel;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  /** Maximum tool-calling rounds per invocation when tools are mounted. */
  readonly maxToolRounds?: number;
  /** When true, stop immediately after tool execution and return tool receipts as `text`. */
  readonly stopAfterToolReceipt?: boolean;
  /** When true, verify systemPrompt + serialized input + maxTokens fit inside endpoint.contextWindow. */
  readonly enforceContextBudget?: boolean;
}

export interface ToolRuntimeHooks {
  readonly signal: AbortSignal;
  readonly recordStep: (step: Omit<ToolStep, "stepNo">) => void;
  readonly recordCallStep: (toolCallId: string, step: ToolStep) => void;
}

export type ToolsFactory = (hooks: ToolRuntimeHooks) => readonly AgentTool[];

export interface ExecutionRequest {
  readonly systemPrompt: string;
  readonly input: Record<string, unknown>;
  readonly profile: ExecutionProfile;
  readonly tools?: readonly AgentTool[] | ToolsFactory;
  readonly signal?: AbortSignal;
  readonly onToolAttempt?: (attempt: Readonly<ToolAttempt>) => void;
}

export interface ExecutionResult {
  readonly text: string;
  /** Native upstream thinking/reasoning content from the assistant message, when present. */
  readonly reasoningText?: string;
  /** Successful training-projected tool steps in execution order. */
  readonly toolSteps: ToolStep[];
  /** Full per-call tool attempt audit log (succeeded, failed, limit_reached, cancelled, invalid). */
  readonly toolAttempts: ToolAttempt[];
  readonly durationMs: number;
}

export interface PiRuntime {
  execute(request: ExecutionRequest): Promise<ExecutionResult>;
}
