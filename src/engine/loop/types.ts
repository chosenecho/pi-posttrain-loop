import type { PublicError } from "../../shared/public-error.js";
import type { ToolAttempt, ToolStep } from "../../shared/types.js";
import type { CompiledRole } from "../role/types.js";
import type { ExecutionProfile, PiRuntime } from "../runtime/types.js";

export interface ExecutionResolveContext {
  readonly roleId: string;
  readonly stage: string;
  readonly turnNo: number;
  readonly attemptNo: number;
}

export interface LoopPolicy {
  readonly maxTurns?: number;
  readonly maxRevisions?: number;
  readonly maxTaskMs?: number;
  readonly concurrency?: number;
  readonly callRetry?: {
    readonly maxAttempts: number;
    readonly delayMs: number;
  };
  readonly warmup?: {
    readonly enabled: boolean;
    readonly keyFn?: (ctx: ExecutionResolveContext & { taskId: string }) => string;
  };
  readonly resolveExecution: (ctx: ExecutionResolveContext) => ExecutionProfile;
}

export interface InvokeMeta {
  readonly stage: string;
  readonly turnNo: number;
  readonly attemptNo: number;
  readonly discriminator?: string;
  readonly inputRefs?: Record<string, unknown>;
  /** Override warmup key for this single call (e.g. `${materialId}:${roleId}`). */
  readonly warmupKey?: string;
}

export interface InvokedStep<TOutput> {
  readonly stepKey: string;
  readonly replayed: boolean;
  readonly rawText: string;
  readonly reasoningText?: string;
  readonly parsed: TOutput;
  readonly toolSteps: ToolStep[];
  readonly toolAttempts: ToolAttempt[];
  readonly durationMs: number;
}

export interface CheckpointRecord {
  readonly roleId: string;
  readonly rawOutput: string;
  readonly reasoningText?: string;
  readonly meta?: Record<string, unknown>;
}

export interface CheckpointAdapter {
  get(stepKey: string): CheckpointRecord | undefined;
  save(stepKey: string, record: CheckpointRecord): void;
  recordInvalid?(stepKey: string, record: { roleId: string; rawOutput: string; reason: string }): void;
}

export interface StepStartEvent {
  readonly taskId: string;
  readonly stepKey: string;
  readonly roleId: string;
  readonly stage: string;
  readonly turnNo: number;
  readonly attemptNo: number;
  readonly inputRefs?: Record<string, unknown>;
}

export interface StepRetryEvent {
  readonly taskId: string;
  readonly stepKey: string;
  readonly roleId: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly nextDelayMs: number;
  readonly error: PublicError;
}

export interface StepFinishEvent {
  readonly taskId: string;
  readonly stepKey: string;
  readonly roleId: string;
  readonly replayed: boolean;
  readonly rawText: string;
  readonly reasoningText?: string;
  readonly toolSteps: readonly ToolStep[];
  readonly toolAttempts: readonly ToolAttempt[];
  readonly durationMs: number;
}

export interface StepErrorEvent {
  readonly taskId: string;
  readonly stepKey: string;
  readonly roleId: string;
  readonly rawOutput?: string;
  readonly error: PublicError;
}

export interface LoopObserver {
  onStepStart?(event: StepStartEvent): void;
  onStepRetry?(event: StepRetryEvent): void;
  onToolAttempt?(event: { taskId: string; stepKey: string; attempt: Readonly<ToolAttempt> }): void;
  onStepFinish?(event: StepFinishEvent): void;
  onStepError?(event: StepErrorEvent): void;
  onTurnCommit?(event: { taskId: string; turnNo: number; payload: unknown }): void;
}

export interface LoopSession {
  readonly taskId: string;
  readonly signal: AbortSignal;
  invoke<TCtx, TOut, TDeps>(
    role: CompiledRole<TCtx, TOut, TDeps>,
    ctx: TCtx,
    meta: InvokeMeta,
  ): Promise<InvokedStep<TOut>>;
  emitTurnCommit(turnNo: number, payload: unknown): void;
}

export interface CreateLoopSessionOptions {
  readonly taskId: string;
  readonly runtime: PiRuntime;
  readonly policy: LoopPolicy;
  readonly signal?: AbortSignal;
  readonly checkpoint?: CheckpointAdapter;
  readonly observer?: LoopObserver;
  readonly warmupGate?: {
    run<T>(key: string, enabled: boolean, fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  };
}
