import { randomUUID } from "node:crypto";
import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import * as completions from "@earendil-works/pi-ai/api/openai-completions";
import { combineSignals, createAttemptCancellation, throwIfAborted } from "../../shared/cancellation.js";
import {
  DEFAULT_REQUEST_MIN_INTERVAL_MS,
  getSharedRequestPacer,
  parseRetryAfterMs,
  validateRequestMinIntervalMs,
} from "../../shared/concurrency.js";
import { PublicError, toPublicError } from "../../shared/public-error.js";
import type { ToolAttempt, ToolStep } from "../../shared/types.js";
import type { EndpointConfig, ExecutionRequest, ExecutionResult, PiRuntime } from "./types.js";

/** The awaited tool promise is the cleanup contract; no race can declare an ignoring tool idle. */
function withCancellation(tool: AgentTool, signal: AbortSignal): AgentTool {
  return {
    ...tool,
    async execute(id, input, sdkSignal, onUpdate) {
      const combined = combineSignals(signal, sdkSignal);
      throwIfAborted(combined);
      return tool.execute(id, input, combined, onUpdate);
    },
  };
}

function createModelRegistry(endpoint: EndpointConfig, maxTokens: number): {
  model: Model<"openai-completions">;
  models: ReturnType<typeof createModels>;
} {
  const model: Model<"openai-completions"> = {
    id: endpoint.modelId,
    name: endpoint.modelId,
    provider: "pi-posttrain-loop",
    api: "openai-completions",
    baseUrl: endpoint.baseUrl,
    input: ["text"],
    reasoning: true,
    thinkingLevelMap: { max: "max" },
    contextWindow: endpoint.contextWindow,
    maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
      maxTokensField: "max_tokens",
    },
  };
  const models = createModels();
  models.setProvider(createProvider({
    id: "pi-posttrain-loop",
    baseUrl: endpoint.baseUrl,
    auth: {
      apiKey: {
        name: "LLM_API_KEY",
        resolve: async () => ({ auth: { apiKey: endpoint.apiKey }, source: "LLM_API_KEY" }),
      },
    },
    models: [model],
    api: completions,
  }));
  return { model, models };
}

function extractThinkingText(content: ReadonlyArray<{ type: string; thinking?: string }>): string | undefined {
  const parts = content
    .filter((part): part is { type: "thinking"; thinking: string } => part.type === "thinking" && typeof part.thinking === "string")
    .map((part) => part.thinking)
    .filter((text) => text.length > 0);
  if (parts.length === 0) return undefined;
  return parts.join("\n");
}

/**
 * Domain-agnostic Pi Agent execution kernel.
 *
 * Hides per-invocation isolated `Agent` creation, baseUrl-shared pacing with 429 cooldown,
 * redirect-free fetch, tool execution budgets & audit projection, native reasoning extraction,
 * and strict cancellation + idle draining.
 */
export function createPiRuntime(): PiRuntime {
  return {
    async execute(request: ExecutionRequest): Promise<ExecutionResult> {
      const { systemPrompt, input, profile, signal } = request;
      const { endpoint } = profile;
      throwIfAborted(signal);

      const serializedInput = JSON.stringify(input);
      if (profile.enforceContextBudget) {
        const inputBytes = Buffer.byteLength(systemPrompt) + Buffer.byteLength(serializedInput);
        if (inputBytes + 1024 + profile.maxTokens > endpoint.contextWindow) {
          throw new Error("输入证据与输出预留超过 LLM_CONTEXT_WINDOW 的保守预算，请使用支持更长上下文的模型配置");
        }
      }

      const minIntervalMs = validateRequestMinIntervalMs(endpoint.minIntervalMs ?? DEFAULT_REQUEST_MIN_INTERVAL_MS);
      const pacer = getSharedRequestPacer(endpoint.baseUrl);
      // Pace outgoing dispatches before starting the per-attempt timeout clock so queueing
      // behind peer workers never gets misreported as an upstream model timeout.
      await pacer.acquire(minIntervalMs, signal);
      throwIfAborted(signal);

      const startedAt = performance.now();
      const timeout = createAttemptCancellation(signal, profile.timeoutMs);
      const { model, models } = createModelRegistry(endpoint, profile.maxTokens);

      try {
        let initialPermitConsumed = false;
        let httpStatus: number | undefined;
        const capturedSteps: ToolStep[] = [];
        const attemptId = randomUUID();
        const toolAttempts: ToolAttempt[] = [];
        const projectedSteps = new Map<ToolAttempt, ToolStep>();
        let batchId = 0;
        let batchCalls = new Map<string, ToolAttempt>();

        const recordCallStep = (toolCallId: string, step: ToolStep) => {
          if (timeout.signal.aborted) return;
          const call = batchCalls.get(toolCallId);
          if (call) projectedSteps.set(call, step);
        };

        const recordStep = (step: Omit<ToolStep, "stepNo">): void => {
          if (timeout.signal.aborted) return;
          capturedSteps.push({
            ...step,
            stepNo: capturedSteps.length + 1,
          });
        };

        const rawTools = typeof request.tools === "function"
          ? request.tools({ signal: timeout.signal, recordStep, recordCallStep })
          : (request.tools ?? []);
        const tools = rawTools.map((tool) => withCancellation(tool, timeout.signal));
        const hasTools = tools.length > 0;
        const stopAfterToolReceipt = Boolean(profile.stopAfterToolReceipt);
        const maxToolRounds = profile.maxToolRounds ?? (hasTools && !stopAfterToolReceipt ? 5 : 0);
        let toolRounds = 0;

        // A fresh Agent per invocation prevents cross-role and cross-question history leaks.
        const agent = new Agent({
          initialState: {
            systemPrompt,
            model,
            tools,
            thinkingLevel: profile.thinkingLevel,
          },
          finishTurn: (turn) => {
            if (stopAfterToolReceipt || !hasTools) return { action: "end" };
            if (timeout.signal.aborted) return { action: "end" };
            if (turn.toolResults.length === 0) return { action: "end" };
            toolRounds++;
            if (toolRounds > maxToolRounds) {
              return { action: "end" };
            }
            return undefined;
          },
          streamFn: (selectedModel, context, streamOptions) => models.streamSimple(selectedModel, context, {
            ...streamOptions,
            signal: combineSignals(timeout.signal, streamOptions?.signal),
            maxTokens: profile.maxTokens,
            timeoutMs: profile.timeoutMs,
            maxRetries: 0,
            fetch: async (req, init) => {
              if (initialPermitConsumed) {
                await pacer.acquire(minIntervalMs, combineSignals(timeout.signal, init?.signal ?? undefined));
              } else {
                initialPermitConsumed = true;
              }
              // Redirects could forward model inputs or credentials beyond the configured API root.
              const response = await globalThis.fetch(req, { ...init, redirect: "manual" });
              httpStatus = response.status;
              if (response.status === 429) {
                const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
                pacer.cooldown(retryAfterMs ?? Math.max(minIntervalMs * 2, 1000));
              }
              return response;
            },
          }),
        });

        let auditFailed = false;
        let auditFailure: unknown;
        const reportAttempt = (attempt: ToolAttempt) => {
          if (!request.onToolAttempt || auditFailed) return;
          try {
            request.onToolAttempt(structuredClone(attempt));
          } catch (error) {
            auditFailed = true;
            auditFailure = error;
            agent.abort();
          }
        };

        const unsubscribe = agent.subscribe((event) => {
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
            call.status = timeout.signal.aborted
              ? "cancelled"
              : skipped
                ? "limit_reached"
                : event.isError
                  ? event.durationMs === undefined ? "invalid_arguments" : "failed"
                  : "succeeded";
            call.durationMs = event.durationMs;
            if (call.status !== "succeeded") {
              call.errorCode = timeout.signal.aborted
                ? (timeout.signal.reason as PublicError).code
                : skipped
                  ? "tool_limit_reached"
                  : event.durationMs === undefined ? "tool_arguments_invalid" : "tool_execution_failed";
            }
            reportAttempt(call);
          }
        });

        const abortAgent = () => agent.abort();
        timeout.signal.addEventListener("abort", abortAgent, { once: true });

        try {
          throwIfAborted(timeout.signal);
          await agent.prompt(serializedInput);
          if (auditFailed) throw auditFailure;
          throwIfAborted(timeout.signal);

          const last = agent.state.messages.findLast((message) => message.role === "assistant");
          if (!last || last.role !== "assistant") {
            throw new PublicError("model_missing_message", { httpStatus });
          }

          const reasoningText = extractThinkingText(last.content as ReadonlyArray<{ type: string; thinking?: string }>);
          const durationMs = Math.round(performance.now() - startedAt);
          const toolSteps = [
            ...toolAttempts.flatMap((call) => {
              const step = projectedSteps.get(call);
              return call.status === "succeeded" && step
                ? [{ ...step, ...(call.preCallThought ? { preCallThought: call.preCallThought } : {}) }]
                : [];
            }),
            ...capturedSteps,
          ].map((step, index) => ({ ...step, stepNo: index + 1 }));

          if (stopAfterToolReceipt && last.stopReason === "toolUse" && hasTools) {
            const results = agent.state.messages.filter((message) => message.role === "toolResult");
            if (results.length === 0) throw new PublicError("model_tool_missing_receipt", { httpStatus });
            const receipt = results
              .flatMap((message) => message.content)
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("\n");
            if (results.some((message) => message.isError)) {
              throw new PublicError("model_tool_failed", { httpStatus });
            }
            return {
              text: receipt,
              ...(reasoningText !== undefined ? { reasoningText } : {}),
              toolSteps,
              toolAttempts,
              durationMs,
            };
          }

          if (last.stopReason !== "stop") {
            throw new PublicError("model_incomplete", { httpStatus, stopReason: last.stopReason });
          }

          const text = last.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("");
          if (!text.trim()) throw new PublicError("model_empty_output", { httpStatus });

          return {
            text,
            ...(reasoningText !== undefined ? { reasoningText } : {}),
            toolSteps,
            toolAttempts,
            durationMs,
          };
        } catch (error) {
          if (auditFailed) throw auditFailure;
          throwIfAborted(timeout.signal);
          if (error instanceof PublicError) throw error;
          throw new PublicError("model_request_failed", {
            httpStatus: httpStatus ?? toPublicError(error).httpStatus,
          });
        } finally {
          timeout.signal.removeEventListener("abort", abortAgent);
          agent.abort();
          try {
            try {
              await agent.waitForIdle();
            } catch {
              throw new PublicError("adapter_cleanup_failed");
            }
          } finally {
            try {
              for (const call of toolAttempts) {
                if (call.status !== "attempted") continue;
                call.status = timeout.signal.aborted ? "cancelled" : "failed";
                call.errorCode = timeout.signal.aborted
                  ? (timeout.signal.reason as PublicError).code
                  : "tool_execution_failed";
                reportAttempt(call);
              }
            } finally {
              unsubscribe();
            }
          }
        }
      } finally {
        timeout.dispose();
      }
    },
  };
}
