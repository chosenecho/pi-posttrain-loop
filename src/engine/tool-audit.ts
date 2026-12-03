import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { PublicError } from "../shared/public-error.js";
import type { ToolAttempt, ToolStep } from "../shared/types.js";

export interface ToolRuntimeHooks {
  readonly signal: AbortSignal;
  readonly recordStep: (step: Omit<ToolStep, "stepNo">) => void;
  readonly recordCallStep: (toolCallId: string, step: ToolStep) => void;
}

export interface CreateToolAuditOptions {
  readonly attemptId: string;
  readonly signal: AbortSignal;
  readonly onToolAttempt?: (attempt: Readonly<ToolAttempt>) => void;
  readonly onAuditFailure?: () => void;
}

export interface ToolAuditTracker {
  readonly hooks: ToolRuntimeHooks;
  handleEvent(event: AgentEvent): void;
  finalizePending(): void;
  getToolSteps(): ToolStep[];
  getToolAttempts(): ToolAttempt[];
  getAuditFailure(): { readonly failed: boolean; readonly error?: unknown };
}

/**
 * Tracks per-call Pi Agent tool attempts and projects succeeded calls into
 * ordered training `ToolStep[]` snapshots with pre-call thinking attached.
 */
export function createToolAuditTracker(options: CreateToolAuditOptions): ToolAuditTracker {
  const { attemptId, signal, onToolAttempt, onAuditFailure } = options;
  const capturedSteps: ToolStep[] = [];
  const toolAttempts: ToolAttempt[] = [];
  const projectedSteps = new Map<ToolAttempt, ToolStep>();
  let batchId = 0;
  let batchCalls = new Map<string, ToolAttempt>();
  let auditFailed = false;
  let auditFailure: unknown;

  const reportAttempt = (attempt: ToolAttempt): void => {
    if (!onToolAttempt || auditFailed) return;
    try {
      onToolAttempt(structuredClone(attempt));
    } catch (error) {
      auditFailed = true;
      auditFailure = error;
      onAuditFailure?.();
    }
  };

  const hooks: ToolRuntimeHooks = {
    signal,
    recordCallStep(toolCallId, step) {
      if (signal.aborted) return;
      const call = batchCalls.get(toolCallId);
      if (call) projectedSteps.set(call, step);
    },
    recordStep(step) {
      if (signal.aborted) return;
      capturedSteps.push({
        ...step,
        stepNo: capturedSteps.length + 1,
      });
    },
  };

  return {
    hooks,
    handleEvent(event) {
      if (event.type === "message_end" && event.message.role === "assistant") {
        const calls = event.message.content.filter((part) => part.type === "toolCall");
        if (calls.length === 0) return;
        batchId++;
        batchCalls = new Map();
        const thought = event.message.content
          .filter((part) => part.type === "thinking")
          .map((part) => part.thinking.trim())
          .filter(Boolean)
          .join("\n");
        calls.forEach((call, sourceIndex) => {
          const attempt: ToolAttempt = {
            attemptId,
            batchId,
            toolCallId: call.id,
            sourceIndex,
            toolName: call.name,
            arguments: call.arguments,
            status: "attempted",
            ...(thought ? { preCallThought: thought } : {}),
          };
          toolAttempts.push(attempt);
          batchCalls.set(call.id, attempt);
          reportAttempt(attempt);
        });
      } else if (event.type === "tool_execution_end") {
        const call = batchCalls.get(event.toolCallId);
        if (!call) return;
        const skipped = event.result?.details?.skipped || event.result?.details?.error === "limit_reached";
        call.status = signal.aborted
          ? "cancelled"
          : skipped
            ? "limit_reached"
            : event.isError
              ? event.durationMs === undefined ? "invalid_arguments" : "failed"
              : "succeeded";
        call.durationMs = event.durationMs;
        if (call.status !== "succeeded") {
          call.errorCode = signal.aborted
            ? (signal.reason as PublicError).code
            : skipped
              ? "tool_limit_reached"
              : event.durationMs === undefined ? "tool_arguments_invalid" : "tool_execution_failed";
        }
        reportAttempt(call);
      }
    },
    finalizePending() {
      for (const call of toolAttempts) {
        if (call.status !== "attempted") continue;
        call.status = signal.aborted ? "cancelled" : "failed";
        call.errorCode = signal.aborted
          ? (signal.reason as PublicError).code
          : "tool_execution_failed";
        reportAttempt(call);
      }
    },
    getToolSteps() {
      return [
        ...toolAttempts.flatMap((call) => {
          const step = projectedSteps.get(call);
          return call.status === "succeeded" && step
            ? [{ ...step, ...(call.preCallThought ? { preCallThought: call.preCallThought } : {}) }]
            : [];
        }),
        ...capturedSteps,
      ].map((step, index) => ({ ...step, stepNo: index + 1 }));
    },
    getToolAttempts() {
      return toolAttempts;
    },
    getAuditFailure() {
      return { failed: auditFailed, error: auditFailure };
    },
  };
}
