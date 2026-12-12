import http from "node:http";
import https from "node:https";
import { resolveApiEndpoint } from "../shared/api-config.js";
import { createAttemptCancellation, rethrowIfAborted, throwIfAborted } from "../shared/cancellation.js";
import {
  DEFAULT_REQUEST_MIN_INTERVAL_MS,
  getSharedRequestPacer,
  parseRetryAfterMs,
  validateRequestMinIntervalMs,
} from "../shared/concurrency.js";
import { nonEmpty } from "../shared/schema.js";

export interface DpoChatMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface DpoSampleResponse {
  readonly rawContent: string;
  readonly separateReasoning: string | null;
}

export type DpoSampler = (request: {
  messages: readonly DpoChatMessage[];
  temperature: number;
  topP?: number;
  maxTokens: number;
  signal?: AbortSignal;
}) => Promise<DpoSampleResponse>;

export interface OpenAiDpoSamplerConfig {
  readonly baseUrl: string;
  readonly modelId: string;
  readonly apiKey: string;
  readonly timeoutMs?: number;
  readonly minIntervalMs?: number;
}

function resolveChatCompletionsUrl(baseUrl: string): URL {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) return new URL(trimmed);
  return new URL(`${trimmed}/chat/completions`);
}

function extractMessageParts(payload: unknown): DpoSampleResponse {
  if (!payload || typeof payload !== "object") {
    throw new Error("采样接口返回非 JSON 对象");
  }
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error("采样接口响应缺少 choices");
  }
  const first = choices[0] as {
    message?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown };
  };
  const msg = first?.message;
  if (!msg || typeof msg !== "object") {
    throw new Error("采样接口响应缺少 message");
  }
  const rawContent = typeof msg.content === "string" ? msg.content : "";
  const rawReasoning =
    typeof msg.reasoning_content === "string"
      ? msg.reasoning_content
      : typeof msg.reasoning === "string"
        ? msg.reasoning
        : null;
  return {
    rawContent,
    separateReasoning: rawReasoning && rawReasoning.trim().length > 0 ? rawReasoning : null,
  };
}

/**
 * OpenAI-compatible sampler for DPO that preserves `<think>` tags and captures
 * separate `reasoning_content` / `reasoning` fields without stripping thinking blocks.
 */
export function createOpenAiDpoSampler(config: OpenAiDpoSamplerConfig): DpoSampler {
  const endpointUrl = resolveChatCompletionsUrl(nonEmpty(config.baseUrl, "采样 API 地址"));
  const modelId = nonEmpty(config.modelId, "采样模型 ID");
  const timeoutMs = config.timeoutMs ?? 120_000;
  const minIntervalMs = validateRequestMinIntervalMs(config.minIntervalMs ?? DEFAULT_REQUEST_MIN_INTERVAL_MS);
  const pacer = getSharedRequestPacer(endpointUrl.origin + endpointUrl.pathname);

  return async ({ messages, temperature, topP, maxTokens, signal }) => {
    throwIfAborted(signal);
    await pacer.acquire(minIntervalMs, signal);
    throwIfAborted(signal);

    const attempt = createAttemptCancellation(signal, timeoutMs);
    try {
      const bodyObj: Record<string, unknown> = {
        model: modelId,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: false,
      };
      if (topP !== undefined) bodyObj.top_p = topP;
      const bodyStr = JSON.stringify(bodyObj);

      const response = await new Promise<{
        statusCode: number;
        headers: http.IncomingHttpHeaders;
        text: string;
      }>((resolvePromise, rejectPromise) => {
        const transport = endpointUrl.protocol === "https:" ? https : http;
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(bodyStr)),
        };
        if (config.apiKey.trim()) {
          headers.authorization = `Bearer ${config.apiKey.trim()}`;
        }

        const req = transport.request(
          endpointUrl,
          {
            method: "POST",
            headers,
            signal: attempt.signal,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              resolvePromise({
                statusCode: res.statusCode ?? 0,
                headers: res.headers,
                text: Buffer.concat(chunks).toString("utf8"),
              });
            });
            res.on("error", rejectPromise);
          },
        );
        req.on("error", rejectPromise);
        req.write(bodyStr);
        req.end();
      });

      if (response.statusCode === 429) {
        const retryAfter = parseRetryAfterMs(
          Array.isArray(response.headers["retry-after"])
            ? response.headers["retry-after"][0]
            : response.headers["retry-after"],
        );
        if (retryAfter) pacer.cooldown(retryAfter);
      }

      if (response.statusCode < 200 || response.statusCode >= 300) {
        const snippet = response.text.slice(0, 240).replace(/\s+/g, " ");
        throw new Error(`采样接口 HTTP ${response.statusCode}：${snippet}`);
      }

      const parsed = JSON.parse(response.text) as unknown;
      return extractMessageParts(parsed);
    } catch (error) {
      rethrowIfAborted(error, attempt.signal);
      throw error;
    } finally {
      attempt.dispose();
    }
  };
}

export function resolveDpoSamplerEndpoint(options: {
  baseUrl?: string;
  apiKey?: string;
  env?: NodeJS.ProcessEnv;
} = {}): { baseUrl: string; apiKey: string } {
  const env = options.env ?? process.env;
  return resolveApiEndpoint({
    baseUrl: options.baseUrl ?? env.DPO_CANDIDATE_BASE_URL ?? env.CANDIDATE_LLM_BASE_URL ?? env.LLM_BASE_URL,
    apiKey: options.apiKey ?? env.DPO_CANDIDATE_API_KEY ?? env.CANDIDATE_LLM_API_KEY,
    fallbacks: [
      { baseUrl: env.CANDIDATE_LLM_BASE_URL ?? env.LLM_BASE_URL, apiKey: env.CANDIDATE_LLM_API_KEY },
      { baseUrl: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY },
    ],
    baseUrlLabel: "DPO 基准模型 API 地址",
    apiKeyLabel: "DPO 基准模型 API 密钥",
    allowEmptyKey: true,
  });
}
