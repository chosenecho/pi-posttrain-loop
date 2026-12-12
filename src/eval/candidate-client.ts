import { requestChat } from "../shared/chat-http.js";
import { resolveApiEndpoint } from "../shared/api-config.js";
import { createAttemptCancellation, rethrowIfAborted, throwIfAborted } from "../shared/cancellation.js";
import {
  DEFAULT_REQUEST_MIN_INTERVAL_MS,
  getSharedRequestPacer,
  parseRetryAfterMs,
  validateRequestMinIntervalMs,
} from "../shared/concurrency.js";
import { PublicError, toPublicError } from "../shared/public-error.js";
import { DEFAULT_CALL_MAX_ATTEMPTS, DEFAULT_CALL_RETRY_DELAY_MS, validateCallMaxAttempts, validateCallRetryDelayMs } from "../shared/retry.js";
import { validateConcurrency } from "../shared/schema.js";
import { CANDIDATE_ADAPTER_CONTRACT_VERSION, EvaluationSpecError, type ResolvedEvaluationSpec } from "./evaluation-spec.js";

export { readCandidateIdentityConfig, type CandidateIdentityConfig } from "./evaluation-spec.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface CandidateRequest {
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export type CandidateRunner = (request: CandidateRequest) => Promise<string>;

export interface CandidateOperationalConfig {
  readonly apiKey: string;
  readonly timeoutMs: number;
  readonly minIntervalMs: number;
  readonly concurrency: number;
  readonly callMaxAttempts: number;
  readonly callRetryDelayMs: number;
}

export interface BoundCandidate {
  readonly specHash: string;
  run(request: { messages: ChatMessage[]; signal?: AbortSignal }): Promise<string>;
}

export type CandidateFactory = (spec: ResolvedEvaluationSpec, runtime: CandidateOperationalConfig) => BoundCandidate;

/** Explicit compatibility adapter for a caller-owned runner. Its identity is a caller assertion. */
export function bindCandidate(spec: ResolvedEvaluationSpec, runner: CandidateRunner): BoundCandidate {
  return Object.freeze({
    specHash: spec.hash,
    run: async ({ messages, signal }: { messages: ChatMessage[]; signal?: AbortSignal }) => {
      throwIfAborted(signal);
      const answer = await runner({ messages, temperature: spec.temperature, maxTokens: spec.maxTokens, signal });
      throwIfAborted(signal);
      return answer;
    },
  });
}

function parseEnvMinIntervalMs(raw: string | undefined, envLabel: string): number {
  if (raw === undefined) return DEFAULT_REQUEST_MIN_INTERVAL_MS;
  const trimmed = raw.trim();
  const value = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(value)) {
    throw new Error(`${envLabel} 必须是 0–60000 的整数（毫秒）`);
  }
  return validateRequestMinIntervalMs(value);
}

export function readCandidateOperationalConfig(
  spec: ResolvedEvaluationSpec,
  overrides: Partial<CandidateOperationalConfig> = {},
  env: NodeJS.ProcessEnv = process.env,
): CandidateOperationalConfig {
  const { apiKey } = resolveApiEndpoint({
    baseUrl: spec.endpoint, apiKey: overrides.apiKey,
    fallbacks: [
      { baseUrl: env.CANDIDATE_LLM_BASE_URL ?? env.LLM_BASE_URL, apiKey: env.CANDIDATE_LLM_API_KEY },
      { baseUrl: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY },
    ],
    baseUrlLabel: "候选模型 API 地址", apiKeyLabel: "候选模型密钥", allowEmptyKey: true,
  });
  const timeoutMs = overrides.timeoutMs ?? Number(env.CANDIDATE_LLM_TIMEOUT_MS ?? env.LLM_TIMEOUT_MS ?? 90_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) {
    throw new Error("--timeout-ms 必须是 1–3600000 的整数");
  }
  const minIntervalMs = overrides.minIntervalMs !== undefined
    ? validateRequestMinIntervalMs(overrides.minIntervalMs)
    : parseEnvMinIntervalMs(
      env.CANDIDATE_LLM_MIN_INTERVAL_MS ?? env.LLM_MIN_INTERVAL_MS,
      "CANDIDATE_LLM_MIN_INTERVAL_MS / LLM_MIN_INTERVAL_MS",
    );
  return Object.freeze({
    apiKey, timeoutMs, minIntervalMs,
    concurrency: validateConcurrency(overrides.concurrency ?? 4),
    callMaxAttempts: validateCallMaxAttempts(overrides.callMaxAttempts ?? DEFAULT_CALL_MAX_ATTEMPTS),
    callRetryDelayMs: validateCallRetryDelayMs(overrides.callRetryDelayMs ?? DEFAULT_CALL_RETRY_DELAY_MS),
  });
}

/** Production requests can only obtain model, sampling and output rules from the resolved spec. */
export const createOpenAiCandidate: CandidateFactory = (spec, runtime) => {
  if (spec.adapterContractVersion !== CANDIDATE_ADAPTER_CONTRACT_VERSION) {
    throw new EvaluationSpecError("candidate_identity_mismatch", "生产 candidate adapter 的契约版本与规格不匹配");
  }
  const runner = createOpenAiCandidateRunner({
    baseUrl: spec.endpoint, modelId: spec.modelId, temperature: spec.temperature,
    maxTokens: spec.maxTokens, stripThinkTags: spec.stripThinkTags,
    apiKey: runtime.apiKey, timeoutMs: runtime.timeoutMs, minIntervalMs: runtime.minIntervalMs,
  });
  return Object.freeze({ specHash: spec.hash, run: ({ messages, signal }: { messages: ChatMessage[]; signal?: AbortSignal }) => runner({ messages, signal }) });
};

export interface OpenAiCandidateConfig {
  baseUrl: string;
  modelId: string;
  apiKey: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  minIntervalMs?: number;
  stripThinkTags?: boolean;
  /** Injectable fetch implementation for unit tests. */
  fetchFn?: typeof fetch;
}

/**
 * Strips leading `<think>...</think>` blocks emitted by local reasoning-enabled OpenAI endpoints
 * only when non-empty final answer content follows the block.
 */
export function stripLeadingThinkBlock(text: string): string {
  const match = /^\s*<think>[\s\S]*?<\/think>\s*([\s\S]+)$/i.exec(text);
  return match ? match[1]!.trim() : text.trim();
}

/**
 * Native multi-turn OpenAI-compatible `/chat/completions` client for evaluating candidate models
 * (`base`, `sft-v1`, `dpo-v1`, etc.) in exact ChatML message format without transcript leakage.
 */
export function createOpenAiCandidateRunner(config: OpenAiCandidateConfig): CandidateRunner {
  const normalizedBaseUrl = config.baseUrl.replace(/\/+$/, "");
  const endpoint = `${normalizedBaseUrl}/chat/completions`;
  const minIntervalMs = validateRequestMinIntervalMs(config.minIntervalMs ?? DEFAULT_REQUEST_MIN_INTERVAL_MS);
  const pacer = getSharedRequestPacer(normalizedBaseUrl);

  return async ({ messages, temperature, maxTokens, signal }) => {
    throwIfAborted(signal);
    const queued = performance.now();
    await pacer.acquire(minIntervalMs, signal);
    const queueMs = performance.now()-queued;
    throwIfAborted(signal);
    const cancellation = createAttemptCancellation(signal, config.timeoutMs);
    try {
      throwIfAborted(cancellation.signal);
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (config.apiKey && config.apiKey !== "EMPTY") {
        headers.authorization = `Bearer ${config.apiKey}`;
      }
      const body = JSON.stringify({
        model: config.modelId,
        messages,
        temperature: temperature ?? config.temperature,
        max_tokens: maxTokens ?? config.maxTokens,
        stream: false,
      });

      const { status, contentType, bodyText, retryAfter, parsed } = await requestChat(
        endpoint, headers, body, cancellation.signal, "eval.candidate", config.modelId, queueMs, config.fetchFn);
      throwIfAborted(cancellation.signal);
      if (status === 429) {
        pacer.cooldown(parseRetryAfterMs(retryAfter) ?? Math.max(minIntervalMs * 2, 1000));
      }

      if (status < 200 || status >= 300) {
        throw new PublicError("candidate_http_error", { httpStatus: status });
      }

      if (contentType.includes("text/html") || /^\s*<!doctype\s+html|^\s*<html/i.test(bodyText)) {
        throw new PublicError("candidate_html_response", { httpStatus: status });
      }

      if (parsed === undefined) {
        throw new PublicError("candidate_invalid_json", { httpStatus: status });
      }

      const payload = parsed as {
        error?: { message?: string } | string;
        choices?: Array<{
          finish_reason?: string | null;
          message?: { content?: unknown };
        }>;
      };
      if (payload.error) {
        throw new PublicError("candidate_api_error", { httpStatus: status });
      }

      const choice = payload.choices?.[0];
      if (!choice) {
        throw new PublicError("candidate_missing_choice", { httpStatus: status });
      }
      const rawContent = choice.message?.content;
      let text = "";
      if (typeof rawContent === "string") {
        text = rawContent;
      } else if (Array.isArray(rawContent)) {
        text = rawContent
          .map((part) => (typeof part === "object" && part !== null && "text" in part ? String((part as { text: unknown }).text) : ""))
          .join("");
      }

      const cleaned = config.stripThinkTags !== false ? stripLeadingThinkBlock(text) : text.trim();
      if (!cleaned) {
        throw new PublicError("candidate_empty_output", { httpStatus: status, stopReason: choice.finish_reason });
      }
      return cleaned;
    } catch (error) {
      rethrowIfAborted(error, cancellation.signal);
      throw toPublicError(error, "candidate_request_failed");
    } finally {
      cancellation.dispose();
    }
  };
}
