import type { PiRuntime } from "../engine/index.js";
import { createAttemptCancellation, rethrowIfAborted } from "../shared/cancellation.js";
import { getSharedPiRuntime, piConfigToExecutionProfile, type PiConfig } from "../shared/pi-runner.js";
import { PublicError } from "../shared/public-error.js";
import { DEFAULT_CALL_RETRY_DELAY_MS, runWithRetry, validateCallMaxAttempts } from "../shared/retry.js";
import type { StemRoleRunner } from "./dialogue.js";

export interface StemRunnerProgress {
  role: Parameters<StemRoleRunner>[0]["role"];
  event: "start" | "complete" | "retry" | "failed";
  elapsedMs: number;
  attempt?: number;
  code?: string;
  httpStatus?: number;
  stopReason?: string;
}

/**
 * STEM runner backed directly by `PiRuntime` with first-class `stem.<role>` IDs
 * (no legacy `question/answer` role disguise) and host-enforced context budget checks.
 */
export function createStemRunner(config: PiConfig, options: {
  onProgress?: (event: StemRunnerProgress) => void;
  maxAttempts?: number;
  maxStageMs?: number;
  runtime?: PiRuntime;
} = {}): StemRoleRunner {
  const maxAttempts = validateCallMaxAttempts(options.maxAttempts ?? 2);
  const maxStageMs = options.maxStageMs ?? 120_000;
  if (!Number.isSafeInteger(maxStageMs) || maxStageMs < 1 || maxStageMs > 3_600_000) {
    throw new Error("maxStageMs must be an integer from 1 to 3600000 milliseconds");
  }
  const boundedConfig: PiConfig = { ...config, timeoutMs: Math.min(config.timeoutMs, 120_000) };
  const runtime = options.runtime ?? getSharedPiRuntime();

  return async (request) => {
    const roleId = `stem.${request.role}`;
    const profile = piConfigToExecutionProfile(boundedConfig, roleId, {
      enforceContextBudget: true,
    });
    const stage = createAttemptCancellation(request.signal, maxStageMs);
    const started = performance.now();
    const report = (event: StemRunnerProgress["event"], extra: Partial<StemRunnerProgress> = {}) =>
      options.onProgress?.({ role: request.role, event, elapsedMs: Math.round(performance.now() - started), ...extra });
    const failure = (error: unknown) => error instanceof PublicError
      ? { code: error.code, httpStatus: error.httpStatus, stopReason: error.stopReason }
      : {};
    report("start");
    try {
      const result = await runWithRetry({
        onRetry: (attempt, _maxAttempts, error) => report("retry", { attempt, ...failure(error) }),
        maxAttempts,
        delayMs: DEFAULT_CALL_RETRY_DELAY_MS,
        signal: stage.signal,
        run: () => runtime.execute({
          systemPrompt: request.system,
          input: request.prompt,
          profile,
          signal: stage.signal,
        }),
      });
      report("complete");
      return { text: result.text };
    } catch (error) {
      report("failed", failure(error));
      rethrowIfAborted(error, stage.signal);
      throw error;
    } finally {
      stage.dispose();
    }
  };
}
