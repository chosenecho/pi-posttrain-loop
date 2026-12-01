import { createPiRunner, type PiConfig } from "../shared/pi-runner.js";
import { createAttemptCancellation, rethrowIfAborted } from "../shared/cancellation.js";
import { PublicError } from "../shared/public-error.js";
import { DEFAULT_CALL_RETRY_DELAY_MS, runWithRetry, validateCallMaxAttempts } from "../shared/retry.js";
import type { StemRoleRunner } from "./dialogue.js";

const piRoles = { scenario: "question", plan: "answer", solve: "answer", judge: "judge", followup: "followup" } as const;

export interface StemRunnerProgress {
  role: Parameters<StemRoleRunner>[0]["role"];
  event: "start" | "complete" | "retry" | "failed";
  elapsedMs: number;
  attempt?: number;
  code?: string;
  httpStatus?: number;
  stopReason?: string;
}

export function createStemRunner(config: PiConfig, options: {
  onProgress?: (event: StemRunnerProgress) => void;
  maxAttempts?: number;
  maxStageMs?: number;
} = {}): StemRoleRunner {
  const maxAttempts = validateCallMaxAttempts(options.maxAttempts ?? 2);
  const maxStageMs = options.maxStageMs ?? 120_000;
  if (!Number.isSafeInteger(maxStageMs) || maxStageMs < 1 || maxStageMs > 3_600_000) {
    throw new Error("maxStageMs must be an integer from 1 to 3600000 milliseconds");
  }
  const boundedConfig = { ...config, timeoutMs: Math.min(config.timeoutMs, 120_000) };
  const runText = createPiRunner(boundedConfig);
  return async (request) => {
    const input = request.prompt;
    const inputBytes = Buffer.byteLength(request.system) + Buffer.byteLength(JSON.stringify(input));
    if (inputBytes + 1024 + config.maxTokens > config.contextWindow) {
      throw new Error("教材证据与输出预留超过 LLM_CONTEXT_WINDOW 的保守预算，请使用支持更长上下文的模型配置");
    }
    const stage = createAttemptCancellation(request.signal, maxStageMs);
    const roleRequest = { role: piRoles[request.role], systemPrompt: request.system, input, signal: stage.signal };
    const started = performance.now();
    const report = (event: StemRunnerProgress["event"], extra: Partial<StemRunnerProgress> = {}) =>
      options.onProgress?.({ role: request.role, event, elapsedMs: Math.round(performance.now() - started), ...extra });
    const failure = (error: unknown) => error instanceof PublicError ? {
      code: error.code, httpStatus: error.httpStatus, stopReason: error.stopReason,
    } : {};
    report("start");
    try {
      const result = await runWithRetry({
        onRetry: (attempt, _maxAttempts, error) => report("retry", { attempt, ...failure(error) }),
        maxAttempts,
        delayMs: DEFAULT_CALL_RETRY_DELAY_MS,
        signal: stage.signal,
        shouldRetry: (error) =>
          error instanceof PublicError &&
          ((error.code === "model_request_failed" && (error.httpStatus === undefined || error.httpStatus === 429 || error.httpStatus >= 500)) ||
            (error.code === "model_incomplete" && error.httpStatus !== undefined && (error.httpStatus === 429 || error.httpStatus >= 500))),
        run: async () => ({ text: await runText(roleRequest) }),
      });
      report("complete");
      return result;
    } catch (error) {
      report("failed", failure(error));
      rethrowIfAborted(error, stage.signal);
      throw error;
    } finally {
      stage.dispose();
    }
  };
}
