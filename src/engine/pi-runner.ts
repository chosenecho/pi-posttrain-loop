import { beginRequest } from "../shared/usage.js";
import { observeCache } from "../shared/cache-observer.js";
import { randomUUID } from "node:crypto";
import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import * as completions from "@earendil-works/pi-ai/api/openai-completions";
import { combineSignals, createAttemptCancellation, throwIfAborted } from "../shared/cancellation.js";
import {
  DEFAULT_REQUEST_MIN_INTERVAL_MS,
  getSharedRequestPacer,
  parseRetryAfterMs,
  validateRequestMinIntervalMs,
} from "../shared/concurrency.js";
import { PublicError, toPublicError } from "../shared/public-error.js";
import type { ToolAttempt, ToolStep } from "../shared/types.js";
import {
  DEFAULT_MAX_CONTINUATIONS,
  MAX_CONTINUATIONS_LIMIT,
  type EndpointConfig,
  type EngineConfig,
  type ThinkingLevel,
} from "./config.js";
import { createEnvLogger, type Logger } from "./logger.js";
import { createToolAuditTracker, type ToolRuntimeHooks } from "./tool-audit.js";

export type ToolsFactory = (hooks: ToolRuntimeHooks) => readonly AgentTool[];

/**
 * Per-call Pi model & transport parameters.
 *
 * Callers define model ID, thinking level, context window, output token limit,
 * timeout, and optional endpoint overrides directly on each invocation; omitted
 * fields fall back to the client's global `EngineConfig` defaults.
 */
export interface PiModelOptions {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly modelId?: string;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly thinkingLevel?: ThinkingLevel;
  readonly timeoutMs?: number;
  readonly minIntervalMs?: number;
  /** Max automatic continuation turns when upstream stops with `stopReason === "length"` (0 disables). */
  readonly maxContinuations?: number;
}

/** Options meaningful to a single isolated Pi Agent invocation (zero loop/DB metadata). */
export interface PiCallOptions extends PiModelOptions {
  readonly tools?: readonly AgentTool[] | ToolsFactory;
  /** Maximum tool-calling rounds per invocation when tools are mounted. */
  readonly maxToolRounds?: number;
  /** When true, stop immediately after tool execution and return tool receipts as `text`. */
  readonly stopAfterToolReceipt?: boolean;
  /** When true, verify systemPrompt + serialized input + maxTokens fit inside endpoint.contextWindow. */
  readonly enforceContextBudget?: boolean;
  readonly signal?: AbortSignal;
  /** Synchronous runtime audit sink invoked on every tool call start and completion. */
  readonly onToolAttempt?: (attempt: Readonly<ToolAttempt>) => void;
  /** Optional per-call logger overriding the client's default logger. */
  readonly logger?: Logger;
}

export interface PiRequest extends PiCallOptions {
  readonly roleId: string;
  readonly systemPrompt: string;
  readonly input: Record<string, unknown>;
}

export interface PiCallResult {
  readonly text: string;
  /** Native upstream thinking/reasoning content from the assistant message, when present. */
  readonly reasoningText?: string;
  /** Successful training-projected tool steps in execution order. */
  readonly toolSteps: ToolStep[];
  /** Full per-call tool attempt audit log (succeeded, failed, limit_reached, cancelled, invalid). */
  readonly toolAttempts: ToolAttempt[];
  readonly durationMs: number;
}

export interface PiClient {
  execute(request: PiRequest): Promise<PiCallResult>;
}

export interface CreatePiClientOptions {
  readonly logger?: Logger;
}

/** Structural role contract accepted by `callRole` (decoupled from prompt/skill loading). */
export interface RoleCallable<TInput> {
  readonly id: string;
  readonly systemPrompt: string;
  readonly toPayload: (input: TInput) => Record<string, unknown>;
}

interface ResolvedCallParams {
  readonly endpoint: EndpointConfig;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  readonly thinkingLevel: ThinkingLevel;
  readonly maxContinuations: number;
}

function validateMaxContinuations(raw: number | undefined): number {
  const value = raw ?? DEFAULT_MAX_CONTINUATIONS;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_CONTINUATIONS_LIMIT) {
    throw new Error(`maxContinuations 必须是 0–${MAX_CONTINUATIONS_LIMIT} 的整数`);
  }
  return value;
}

function resolveCallParams(defaults: EngineConfig, request: PiModelOptions): ResolvedCallParams {
  return {
    endpoint: {
      baseUrl: request.baseUrl ?? defaults.endpoint.baseUrl,
      modelId: request.modelId ?? defaults.endpoint.modelId,
      apiKey: request.apiKey ?? defaults.endpoint.apiKey,
      contextWindow: request.contextWindow ?? defaults.endpoint.contextWindow,
      minIntervalMs: request.minIntervalMs ?? defaults.endpoint.minIntervalMs,
    },
    maxTokens: request.maxTokens ?? defaults.maxTokens,
    timeoutMs: request.timeoutMs ?? defaults.timeoutMs,
    thinkingLevel: request.thinkingLevel ?? defaults.thinkingLevel,
    maxContinuations: validateMaxContinuations(request.maxContinuations ?? defaults.maxContinuations),
  };
}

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

function extractAssistantText(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content
    .filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

function hasToolCalls(content: ReadonlyArray<{ type: string }>): boolean {
  return content.some((part) => part.type === "toolCall");
}

const MAX_CONTINUATION_OVERLAP_CHARS = 64;
const MIN_CONTINUATION_OVERLAP_CHARS = 4;

/** Splices continuation text onto accumulated output, trimming brief boundary overlap when a model repeats tail chars. */
export function appendContinuationText(accumulated: string, nextChunk: string): string {
  if (!accumulated) return nextChunk;
  if (!nextChunk) return accumulated;
  const maxOverlap = Math.min(accumulated.length, nextChunk.length, MAX_CONTINUATION_OVERLAP_CHARS);
  for (let len = maxOverlap; len >= MIN_CONTINUATION_OVERLAP_CHARS; len--) {
    if (accumulated.endsWith(nextChunk.slice(0, len))) {
      return accumulated + nextChunk.slice(len);
    }
  }
  return accumulated + nextChunk;
}

function buildLengthContinuationPrompt(options: {
  readonly hadVisibleText: boolean;
  readonly expectsToolReceipt: boolean;
}): string {
  if (options.hadVisibleText) {
    return "上一条输出达到长度上限而中断。请紧接上一条已输出内容的末尾继续输出剩余部分，保持相同格式直到完整结束。";
  }
  if (options.expectsToolReceipt) {
    return "上一轮在调用工具前达到长度上限。请直接调用所需工具完成保存。";
  }
  return "上一轮在输出正文前达到长度上限。请直接输出完整最终结果，保持约定格式。";
}

/**
 * Pure Pi Agent orchestrator backed by `@earendil-works/pi-agent-core`.
 *
 * Responsibilities:
 * - Resolves per-call Pi model/thinking/token/timeout parameters against global defaults;
 * - Enforces shared per-`baseUrl` dispatch pacing + 429 `Retry-After` cooldown;
 * - Isolates every invocation in a fresh `Agent` with `redirect: "manual"` fetch;
 * - Orchestrates tool rounds, cancellation, `agent.waitForIdle()` cleanup, and structured logging.
 */
export function createPiClient(defaults: EngineConfig, clientOptions: CreatePiClientOptions = {}): PiClient {
  const defaultLogger = clientOptions.logger ?? createEnvLogger();

  return {
    async execute(request: PiRequest): Promise<PiCallResult> {
      const { systemPrompt, input, signal } = request;
      throwIfAborted(signal);

      const { endpoint, maxTokens, timeoutMs, thinkingLevel, maxContinuations } = resolveCallParams(defaults, request);
      const attemptId = randomUUID();
      const log = (request.logger ?? defaultLogger).child({
        roleId: request.roleId,
        modelId: endpoint.modelId,
        attemptId,
      });

      const serializedInput = JSON.stringify(input);
      if (request.enforceContextBudget) {
        const inputBytes = Buffer.byteLength(systemPrompt) + Buffer.byteLength(serializedInput);
        if (inputBytes + 1024 + maxTokens > endpoint.contextWindow) {
          log.warn("pi.context_budget_exceeded", {
            inputBytes,
            maxTokens,
            contextWindow: endpoint.contextWindow,
          });
          throw new Error("输入证据与输出预留超过 LLM_CONTEXT_WINDOW 的保守预算，请使用支持更长上下文的模型配置");
        }
      }

      const minIntervalMs = validateRequestMinIntervalMs(endpoint.minIntervalMs ?? DEFAULT_REQUEST_MIN_INTERVAL_MS);
      const pacer = getSharedRequestPacer(endpoint.baseUrl);
      // Pace outgoing dispatches before starting the per-attempt timeout clock so queueing
      // behind peer workers never gets misreported as an upstream model timeout.
      const queueStartedAt = performance.now();
      await pacer.acquire(minIntervalMs, signal);
      throwIfAborted(signal);
      const queueWaitMs = Math.round(performance.now() - queueStartedAt);

      const startedAt = performance.now();
      const timeout = createAttemptCancellation(signal, timeoutMs);
      const { model, models } = createModelRegistry(endpoint, maxTokens);

      log.debug("pi.call.start", {
        baseUrl: endpoint.baseUrl,
        thinkingLevel,
        maxTokens,
        timeoutMs,
        queueWaitMs,
      });

      try {
        let round = 0;
        let continuation = false;
        let finish: ReturnType<typeof beginRequest>;
        let cacheReported = false;
        let httpStatus: number | undefined;
        let toolRounds = 0;

        let abortAgentRef: (() => void) | undefined;
        const audit = createToolAuditTracker({
          attemptId,
          signal: timeout.signal,
          onToolAttempt: request.onToolAttempt,
          onAuditFailure: () => abortAgentRef?.(),
        });

        const rawTools = typeof request.tools === "function"
          ? request.tools(audit.hooks)
          : (request.tools ?? []);
        const tools = rawTools.map((tool) => withCancellation(tool, timeout.signal));
        const hasTools = tools.length > 0;
        const stopAfterToolReceipt = Boolean(request.stopAfterToolReceipt);
        const maxToolRounds = request.maxToolRounds ?? (hasTools && !stopAfterToolReceipt ? 5 : 0);

        const agent = new Agent({
          initialState: {
            systemPrompt,
            model,
            tools,
            thinkingLevel,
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
            maxTokens,
            timeoutMs,
            maxRetries: 0,
            fetch: async (req, init) => {
              const queued = performance.now();
              if (round) {
                await pacer.acquire(minIntervalMs, combineSignals(timeout.signal, init?.signal ?? undefined));
              }
              finish?.(httpStatus);
              const wait = round ? performance.now() - queued : queueWaitMs;
              const kind = continuation ? "continuation" : round ? "tool" : "initial";
              continuation = false;
              httpStatus = undefined;
              finish = beginRequest(request.roleId, endpoint.modelId, wait, ++round, kind);
              cacheReported = false;
              // Redirects could forward model inputs or credentials beyond the configured API root.
              const response = await globalThis.fetch(req, { ...init, redirect: "manual" });
              httpStatus = response.status;
              if (response.status === 429) {
                const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
                const cooldownMs = retryAfterMs ?? Math.max(minIntervalMs * 2, 1000);
                pacer.cooldown(cooldownMs);
                log.warn("pi.rate_limit", { httpStatus: 429, cooldownMs, baseUrl: endpoint.baseUrl });
              }
              return finish ? observeCache(response, () => { cacheReported = true; }) : response;
            },
          }),
        });

        abortAgentRef = () => agent.abort();
        const unsubscribe = agent.subscribe((event) => {
          if (event.type === "message_end" && event.message.role === "assistant") {
            finish?.(httpStatus, event.message.usage, cacheReported);
            finish = undefined;
          }
          return audit.handleEvent(event);
        });
        timeout.signal.addEventListener("abort", abortAgentRef, { once: true });

        try {
          throwIfAborted(timeout.signal);
          await agent.prompt(serializedInput);
          const failure = audit.getAuditFailure();
          if (failure.failed) throw failure.error;
          throwIfAborted(timeout.signal);

          let accumulatedText = "";
          const reasoningParts: string[] = [];
          let continuations = 0;

          while (true) {
            const last = agent.state.messages.findLast((message) => message.role === "assistant");
            if (!last || last.role !== "assistant") {
              throw new PublicError("model_missing_message", { httpStatus });
            }

            const lastContent = last.content as ReadonlyArray<{ type: string; text?: string; thinking?: string }>;
            const lastReasoning = extractThinkingText(lastContent);
            if (lastReasoning) reasoningParts.push(lastReasoning);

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
              const durationMs = Math.round(performance.now() - startedAt);
              const toolSteps = audit.getToolSteps();
              const toolAttempts = audit.getToolAttempts();
              const reasoningText = reasoningParts.length > 0 ? reasoningParts.join("\n\n") : undefined;
              log.info("pi.call.done", {
                durationMs,
                toolRounds,
                toolAttempts: toolAttempts.length,
                ...(continuations > 0 ? { continuations } : {}),
                stopReason: "tool_receipt",
              });
              return {
                text: receipt,
                ...(reasoningText !== undefined ? { reasoningText } : {}),
                toolSteps,
                toolAttempts,
                durationMs,
              };
            }

            const chunkText = extractAssistantText(lastContent);

            if (last.stopReason === "stop") {
              accumulatedText = appendContinuationText(accumulatedText, chunkText);
              break;
            }

            if (
              last.stopReason === "length" &&
              continuations < maxContinuations &&
              !hasToolCalls(lastContent)
            ) {
              if (chunkText.length > 0) {
                accumulatedText = appendContinuationText(accumulatedText, chunkText);
              }
              const hadVisibleText = accumulatedText.length > 0;
              continuations++;
              continuation = true;
              log.info("pi.call.continue", {
                continuation: continuations,
                maxContinuations,
                hadVisibleText,
                accumulatedChars: accumulatedText.length,
              });
              throwIfAborted(timeout.signal);
              await agent.prompt(
                buildLengthContinuationPrompt({
                  hadVisibleText,
                  expectsToolReceipt: stopAfterToolReceipt && hasTools,
                }),
              );
              const contFailure = audit.getAuditFailure();
              if (contFailure.failed) throw contFailure.error;
              throwIfAborted(timeout.signal);
              continue;
            }

            throw new PublicError("model_incomplete", { httpStatus, stopReason: last.stopReason });
          }

          const durationMs = Math.round(performance.now() - startedAt);
          const toolSteps = audit.getToolSteps();
          const toolAttempts = audit.getToolAttempts();
          const reasoningText = reasoningParts.length > 0 ? reasoningParts.join("\n\n") : undefined;

          if (!accumulatedText.trim()) throw new PublicError("model_empty_output", { httpStatus });

          log.info("pi.call.done", {
            durationMs,
            toolRounds,
            toolAttempts: toolAttempts.length,
            ...(continuations > 0 ? { continuations } : {}),
            outputChars: accumulatedText.length,
          });
          return {
            text: accumulatedText,
            ...(reasoningText !== undefined ? { reasoningText } : {}),
            toolSteps,
            toolAttempts,
            durationMs,
          };
        } catch (error) {
          const failure = audit.getAuditFailure();
          const durationMs = Math.round(performance.now() - startedAt);
          if (failure.failed) {
            log.error("pi.call.audit_failed", { durationMs, error: failure.error });
            throw failure.error;
          }
          if (timeout.signal.aborted) {
            const abortReason = timeout.signal.reason;
            log.warn("pi.call.aborted", {
              durationMs,
              code: abortReason instanceof PublicError ? abortReason.code : "aborted",
            });
            throwIfAborted(timeout.signal);
          }
          const publicErr = error instanceof PublicError
            ? error
            : new PublicError("model_request_failed", {
                httpStatus: httpStatus ?? toPublicError(error).httpStatus,
              });
          log.warn("pi.call.error", {
            durationMs,
            code: publicErr.code,
            httpStatus: publicErr.httpStatus,
          });
          throw publicErr;
        } finally {
          timeout.signal.removeEventListener("abort", abortAgentRef);
          agent.abort();
          try {
            try {
              await agent.waitForIdle();
            } catch {
              throw new PublicError("adapter_cleanup_failed");
            }
          } finally {
            try {
              audit.finalizePending();
            } finally {
              finish?.(httpStatus);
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

/** Thin bridge applying a role's `toPayload` projection before invoking `PiClient.execute`. */
export function callRole<TInput>(
  client: PiClient,
  role: RoleCallable<TInput>,
  input: TInput,
  options: PiCallOptions = {},
): Promise<PiCallResult> {
  return client.execute({
    roleId: role.id,
    systemPrompt: role.systemPrompt,
    input: role.toPayload(input),
    ...options,
  });
}
