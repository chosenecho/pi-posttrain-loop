import { createAttemptCancellation, throwIfAborted } from "../../shared/cancellation.js";
import { createWarmupGate, runConcurrentPool } from "../../shared/concurrency.js";
import { validateConcurrency, validateMaxAttempts, validateMaxTurns } from "../../shared/schema.js";
import type { PiRuntime } from "../runtime/types.js";
import { createLoopSession } from "./session.js";
import type { CheckpointAdapter, LoopObserver, LoopPolicy, LoopSession } from "./types.js";

export interface ReviseEvaluation<TReview = unknown, TRepair = string> {
  readonly decision: "pass" | "revise" | "drop";
  readonly feedback?: string;
  readonly repair?: TRepair;
  readonly review?: TReview;
}

export interface ReviseAttemptRecord<TArtifact, TReview = unknown, TRepair = string> {
  readonly attemptNo: number;
  readonly artifact?: TArtifact;
  readonly hostRejected: boolean;
  readonly evaluation: ReviseEvaluation<TReview, TRepair>;
}

export interface ReviseLoopResult<TArtifact, TReview = unknown, TRepair = string> {
  readonly status: "pass" | "drop" | "exhausted";
  readonly artifact?: TArtifact;
  readonly finalEvaluation?: ReviseEvaluation<TReview, TRepair>;
  readonly attempts: ReviseAttemptRecord<TArtifact, TReview, TRepair>[];
}

export interface RunReviseLoopOptions<TArtifact, TReview = unknown, TRepair = string> {
  readonly maxAttempts: number;
  readonly signal?: AbortSignal;
  readonly produce: (ctx: {
    attemptNo: number;
    previousArtifact?: TArtifact;
    feedback?: string;
    repair?: TRepair;
  }) => Promise<TArtifact>;
  /**
   * Optional synchronous or async host verifier (e.g. CoT rule checks, STEM ledger/placeholder checks).
   * When it returns a non-pass evaluation, the LLM judge step is skipped for this attempt.
   */
  readonly hostVerify?: (ctx: {
    attemptNo: number;
    artifact: TArtifact;
  }) => Promise<ReviseEvaluation<TReview, TRepair> | null> | ReviseEvaluation<TReview, TRepair> | null;
  /** Optional LLM critic/judge step run only after `hostVerify` passes (or is absent). */
  readonly judge?: (ctx: {
    attemptNo: number;
    artifact: TArtifact;
  }) => Promise<ReviseEvaluation<TReview, TRepair>>;
  readonly onAttemptComplete?: (record: ReviseAttemptRecord<TArtifact, TReview, TRepair>) => void;
}

/**
 * Reusable Generate -> [HostVerifier] -> [Judge] -> Revise programmatic loop rhythm.
 * Controls attempt budget, host-before-LLM short-circuiting, feedback forwarding, and repair routing.
 */
export async function runReviseLoop<TArtifact, TReview = unknown, TRepair = string>(
  options: RunReviseLoopOptions<TArtifact, TReview, TRepair>,
): Promise<ReviseLoopResult<TArtifact, TReview, TRepair>> {
  const maxAttempts = validateMaxAttempts(options.maxAttempts);
  const attempts: ReviseAttemptRecord<TArtifact, TReview, TRepair>[] = [];
  let previousArtifact: TArtifact | undefined;
  let feedback: string | undefined;
  let repair: TRepair | undefined;

  for (let attemptNo = 1; attemptNo <= maxAttempts; attemptNo++) {
    throwIfAborted(options.signal);
    const artifact = await options.produce({
      attemptNo,
      ...(previousArtifact !== undefined ? { previousArtifact } : {}),
      ...(feedback !== undefined ? { feedback } : {}),
      ...(repair !== undefined ? { repair } : {}),
    });
    throwIfAborted(options.signal);

    let hostRejected = false;
    let evaluation: ReviseEvaluation<TReview, TRepair> | null = null;
    if (options.hostVerify) {
      evaluation = await options.hostVerify({ attemptNo, artifact });
      if (evaluation && evaluation.decision !== "pass") {
        hostRejected = true;
      }
    }

    if (!evaluation || (evaluation.decision === "pass" && options.judge)) {
      evaluation = options.judge
        ? await options.judge({ attemptNo, artifact })
        : (evaluation ?? { decision: "pass" });
    }

    const record: ReviseAttemptRecord<TArtifact, TReview, TRepair> = {
      attemptNo,
      artifact,
      hostRejected,
      evaluation,
    };
    attempts.push(record);
    options.onAttemptComplete?.(record);

    if (evaluation.decision === "pass") {
      return { status: "pass", artifact, finalEvaluation: evaluation, attempts };
    }
    if (evaluation.decision === "drop") {
      return { status: "drop", artifact, finalEvaluation: evaluation, attempts };
    }
    previousArtifact = artifact;
    feedback = evaluation.feedback;
    repair = evaluation.repair;
  }

  const last = attempts[attempts.length - 1];
  return {
    status: "exhausted",
    ...(last?.artifact !== undefined ? { artifact: last.artifact } : {}),
    ...(last ? { finalEvaluation: last.evaluation } : {}),
    attempts,
  };
}

export type NextTurnDecision<TNextInput> =
  | { readonly action: "continue"; readonly nextInput: TNextInput }
  | { readonly action: "stop"; readonly reason?: string };

export interface RunMultiTurnLoopOptions<TTurnInput, TTurnResult> {
  readonly maxTurns: number;
  readonly initialInput: TTurnInput;
  readonly signal?: AbortSignal;
  readonly runTurn: (ctx: {
    turnNo: number;
    input: TTurnInput;
    history: readonly TTurnResult[];
  }) => Promise<{ readonly status: "pass" | "stop" | "abort"; readonly result?: TTurnResult; readonly reason?: string }>;
  readonly decideNext?: (ctx: {
    turnNo: number;
    lastResult: TTurnResult;
    history: readonly TTurnResult[];
  }) => Promise<NextTurnDecision<TTurnInput>>;
}

export interface MultiTurnLoopResult<TTurnResult> {
  readonly status: "completed" | "aborted";
  readonly stopReason: "turn_limit" | "decider_stop" | "turn_stop" | "turn_abort";
  readonly reason?: string;
  readonly turns: TTurnResult[];
}

/**
 * Reusable Turn 1..N multi-turn dialogue coordinator.
 * Keeps turn progression, early termination, and turn-limit accounting out of business code.
 */
export async function runMultiTurnLoop<TTurnInput, TTurnResult>(
  options: RunMultiTurnLoopOptions<TTurnInput, TTurnResult>,
): Promise<MultiTurnLoopResult<TTurnResult>> {
  const maxTurns = validateMaxTurns(options.maxTurns);
  const turns: TTurnResult[] = [];
  let currentInput = options.initialInput;

  for (let turnNo = 1; turnNo <= maxTurns; turnNo++) {
    throwIfAborted(options.signal);
    const turn = await options.runTurn({ turnNo, input: currentInput, history: turns });
    if (turn.status === "abort") {
      return { status: "aborted", stopReason: "turn_abort", ...(turn.reason ? { reason: turn.reason } : {}), turns };
    }
    if (turn.result !== undefined) {
      turns.push(turn.result);
    }
    if (turn.status === "stop") {
      return { status: "completed", stopReason: "turn_stop", ...(turn.reason ? { reason: turn.reason } : {}), turns };
    }
    if (turnNo === maxTurns) {
      return { status: "completed", stopReason: "turn_limit", turns };
    }
    if (!options.decideNext || turn.result === undefined) {
      return { status: "completed", stopReason: "turn_limit", turns };
    }
    const next = await options.decideNext({ turnNo, lastResult: turn.result, history: turns });
    if (next.action === "stop") {
      return { status: "completed", stopReason: "decider_stop", ...(next.reason ? { reason: next.reason } : {}), turns };
    }
    currentInput = next.nextInput;
  }

  return { status: "completed", stopReason: "turn_limit", turns };
}

export interface RunBatchPoolOptions<TTask> {
  readonly tasks: readonly TTask[];
  readonly getTaskId: (task: TTask, index: number) => string;
  readonly runtime: PiRuntime;
  readonly policy: LoopPolicy;
  readonly signal?: AbortSignal;
  readonly staggerMs?: number;
  readonly getCheckpoint?: (task: TTask, index: number) => CheckpointAdapter | undefined;
  readonly observer?: LoopObserver;
  readonly worker: (task: TTask, session: LoopSession, index: number) => Promise<void>;
}

/**
 * Bounded concurrent batch runner creating an isolated `LoopSession` + per-task timeout budget
 * for every item while sharing a single WarmupGate across the batch.
 */
export async function runBatchPool<TTask>(options: RunBatchPoolOptions<TTask>): Promise<void> {
  const concurrency = validateConcurrency(options.policy.concurrency ?? 1);
  const warmupGate = createWarmupGate();
  await runConcurrentPool(
    options.tasks,
    concurrency,
    async (task, index, workerSignal) => {
      throwIfAborted(workerSignal);
      const taskId = options.getTaskId(task, index);
      const taskCancel = options.policy.maxTaskMs !== undefined
        ? createAttemptCancellation(workerSignal, options.policy.maxTaskMs)
        : undefined;
      try {
        const session = createLoopSession({
          taskId,
          runtime: options.runtime,
          policy: options.policy,
          signal: taskCancel?.signal ?? workerSignal,
          checkpoint: options.getCheckpoint?.(task, index),
          observer: options.observer,
          warmupGate,
        });
        await options.worker(task, session, index);
      } finally {
        taskCancel?.dispose();
      }
    },
    { signal: options.signal, staggerMs: options.staggerMs },
  );
}
