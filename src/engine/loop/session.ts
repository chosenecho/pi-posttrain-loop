import { combineSignals, isOperationAborted, throwIfAborted } from "../../shared/cancellation.js";
import { createWarmupGate } from "../../shared/concurrency.js";
import { PublicError, publicErrorMessage, toPublicError } from "../../shared/public-error.js";
import {
  DEFAULT_CALL_RETRY_DELAY_MS,
  runWithRetry,
  validateCallMaxAttempts,
  validateCallRetryDelayMs,
} from "../../shared/retry.js";
import type { CompiledRole } from "../role/types.js";
import type { ExecutionProfile, ToolsFactory } from "../runtime/types.js";
import type {
  CreateLoopSessionOptions,
  InvokeMeta,
  InvokedStep,
  LoopSession,
} from "./types.js";

export function buildStepKey(taskId: string, roleId: string, meta: InvokeMeta): string {
  const base = `${taskId}|t=${meta.turnNo}|a=${meta.attemptNo}|s=${meta.stage}|r=${roleId}`;
  return meta.discriminator ? `${base}|d=${meta.discriminator}` : base;
}

/**
 * Creates a programmatic multi-role loop session for a single task.
 *
 * Enforces:
 * - Deterministic `stepKey` checkpoint replay before touching the network;
 * - Per-role / per-stage / per-attempt `ExecutionProfile` resolution (thinkingLevel, endpoint, budgets);
 * - Warmup gating, retry with backoff, and strict output-contract parsing (`model_output_invalid`);
 * - Zero SQLite coupling via `CheckpointAdapter` and `LoopObserver`.
 */
export function createLoopSession(options: CreateLoopSessionOptions): LoopSession {
  const { taskId, runtime, policy, checkpoint, observer } = options;
  const controller = new AbortController();
  const signal = combineSignals(options.signal, controller.signal) ?? controller.signal;
  const warmupGate = options.warmupGate ?? createWarmupGate();
  const callMaxAttempts = validateCallMaxAttempts(policy.callRetry?.maxAttempts ?? 1);
  const callRetryDelayMs = validateCallRetryDelayMs(policy.callRetry?.delayMs ?? DEFAULT_CALL_RETRY_DELAY_MS);
  const warmupEnabled = Boolean(policy.warmup?.enabled);

  return {
    taskId,
    signal,

    async invoke<TCtx, TOut, TDeps>(
      role: CompiledRole<TCtx, TOut, TDeps>,
      ctx: TCtx,
      meta: InvokeMeta,
    ): Promise<InvokedStep<TOut>> {
      throwIfAborted(signal);
      const roleId = role.spec.id;
      const stepKey = buildStepKey(taskId, roleId, meta);

      const cached = checkpoint?.get(stepKey);
      if (cached !== undefined) {
        try {
          const parsed = role.spec.parseOutput(cached.rawOutput, ctx);
          observer?.onStepFinish?.({
            taskId,
            stepKey,
            roleId,
            replayed: true,
            rawText: cached.rawOutput,
            ...(cached.reasoningText !== undefined ? { reasoningText: cached.reasoningText } : {}),
            toolSteps: [],
            toolAttempts: [],
            durationMs: 0,
          });
          return {
            stepKey,
            replayed: true,
            rawText: cached.rawOutput,
            ...(cached.reasoningText !== undefined ? { reasoningText: cached.reasoningText } : {}),
            parsed,
            toolSteps: [],
            toolAttempts: [],
            durationMs: 0,
          };
        } catch (error) {
          const publicErr = toPublicError(error, "model_output_invalid");
          checkpoint?.recordInvalid?.(stepKey, {
            roleId,
            rawOutput: cached.rawOutput,
            reason: publicErrorMessage(publicErr),
          });
          observer?.onStepError?.({ taskId, stepKey, roleId, rawOutput: cached.rawOutput, error: publicErr });
          throw publicErr;
        }
      }

      observer?.onStepStart?.({
        taskId,
        stepKey,
        roleId,
        stage: meta.stage,
        turnNo: meta.turnNo,
        attemptNo: meta.attemptNo,
        ...(meta.inputRefs ? { inputRefs: meta.inputRefs } : {}),
      });

      const resolveCtx = {
        roleId,
        stage: meta.stage,
        turnNo: meta.turnNo,
        attemptNo: meta.attemptNo,
      };
      const warmupKey = meta.warmupKey
        ?? policy.warmup?.keyFn?.({ ...resolveCtx, taskId })
        ?? roleId;

      let lastRawOutput: string | undefined;
      try {
        const result = await runWithRetry({
          maxAttempts: callMaxAttempts,
          delayMs: callRetryDelayMs,
          signal,
          shouldRetry: (error) => !isOperationAborted(error),
          run: async () => {
            lastRawOutput = undefined;
            const resolved = policy.resolveExecution(resolveCtx);
            const roleMaxRounds = typeof role.spec.defaultMaxToolRounds === "function"
              ? role.spec.defaultMaxToolRounds(ctx, role.toolDeps)
              : role.spec.defaultMaxToolRounds;
            const profile: ExecutionProfile = {
              ...resolved,
              thinkingLevel: resolved.thinkingLevel ?? role.spec.defaultThinking ?? "high",
              ...(resolved.maxToolRounds === undefined && roleMaxRounds !== undefined
                ? { maxToolRounds: roleMaxRounds }
                : {}),
              ...(resolved.stopAfterToolReceipt === undefined && role.spec.stopAfterToolReceipt !== undefined
                ? { stopAfterToolReceipt: role.spec.stopAfterToolReceipt }
                : {}),
            };
            const wireInput = role.spec.buildInput(ctx);
            const toolsFactory: ToolsFactory | undefined = role.spec.buildTools
              ? (hooks) => role.spec.buildTools!(ctx, role.toolDeps, hooks)
              : undefined;

            const execResult = await warmupGate.run(
              warmupKey,
              warmupEnabled,
              () => runtime.execute({
                systemPrompt: role.systemPrompt,
                input: wireInput,
                profile,
                ...(toolsFactory ? { tools: toolsFactory } : {}),
                signal,
                onToolAttempt: observer?.onToolAttempt
                  ? (attempt) => observer.onToolAttempt!({ taskId, stepKey, attempt })
                  : undefined,
              }),
              signal,
            );
            throwIfAborted(signal);
            lastRawOutput = execResult.text;

            let parsed: TOut;
            try {
              parsed = role.spec.parseOutput(execResult.text, ctx);
            } catch (error) {
              const publicErr = toPublicError(error, "model_output_invalid");
              checkpoint?.recordInvalid?.(stepKey, {
                roleId,
                rawOutput: execResult.text,
                reason: publicErrorMessage(publicErr),
              });
              throw publicErr;
            }
            return { execResult, parsed };
          },
          onRetry: (attempt, maxAttempts, error, nextDelayMs) => {
            observer?.onStepRetry?.({
              taskId,
              stepKey,
              roleId,
              attempt,
              maxAttempts,
              nextDelayMs,
              error: toPublicError(error),
            });
          },
        });

        checkpoint?.save(stepKey, {
          roleId,
          rawOutput: result.execResult.text,
          ...(result.execResult.reasoningText !== undefined ? { reasoningText: result.execResult.reasoningText } : {}),
        });

        observer?.onStepFinish?.({
          taskId,
          stepKey,
          roleId,
          replayed: false,
          rawText: result.execResult.text,
          ...(result.execResult.reasoningText !== undefined ? { reasoningText: result.execResult.reasoningText } : {}),
          toolSteps: result.execResult.toolSteps,
          toolAttempts: result.execResult.toolAttempts,
          durationMs: result.execResult.durationMs,
        });

        return {
          stepKey,
          replayed: false,
          rawText: result.execResult.text,
          ...(result.execResult.reasoningText !== undefined ? { reasoningText: result.execResult.reasoningText } : {}),
          parsed: result.parsed,
          toolSteps: result.execResult.toolSteps,
          toolAttempts: result.execResult.toolAttempts,
          durationMs: result.execResult.durationMs,
        };
      } catch (error) {
        const publicErr = error instanceof PublicError ? error : toPublicError(error);
        observer?.onStepError?.({
          taskId,
          stepKey,
          roleId,
          ...(lastRawOutput !== undefined ? { rawOutput: lastRawOutput } : {}),
          error: publicErr,
        });
        throw error;
      }
    },

    emitTurnCommit(turnNo: number, payload: unknown): void {
      observer?.onTurnCommit?.({ taskId, turnNo, payload });
    },
  };
}
