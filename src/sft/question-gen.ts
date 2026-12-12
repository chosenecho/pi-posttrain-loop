import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  callRole,
  createEnvLogger,
  createPiClient,
  sanitizeEngineConfig,
  type EngineConfig,
  type Logger,
  type PiClient,
  type PiModelOptions,
} from "../engine/index.js";
import { combineSignals, isOperationAborted, rethrowIfAborted, throwIfAborted } from "../shared/cancellation.js";
import { runConcurrentPool } from "../shared/concurrency.js";
import { bindRolePrompt } from "../shared/prompt-loader.js";
import { PublicError, publicErrorMessage, toPublicError } from "../shared/public-error.js";
import {
  DEFAULT_CALL_RETRY_DELAY_MS,
  runWithRetry,
  validateCallMaxAttempts,
  validateCallRetryDelayMs,
} from "../shared/retry.js";
import { validateConcurrency } from "../shared/schema.js";
import type { SftProfile, SkillSnapshot } from "../shared/types.js";
import { extractVideoKey, normalizeText, sha256Hex } from "../shared/utils.js";
import { sftQuestionRole } from "./roles.js";
import type { DataMakerStore } from "./store/index.js";
import { createSaveQuestionsTool, type SaveReceipt } from "./tools.js";

/** In-memory or DB-backed material record consumed by SFT question generation. */
export interface SftQuestionMaterial {
  readonly id?: number;
  readonly videoId: string;
  readonly content: string;
  readonly sha256?: string;
  readonly sourcePath?: string | null;
  readonly partCount?: number;
}

export interface RunQuestionGenerationOptions {
  readonly store: DataMakerStore;
  readonly signal?: AbortSignal;
  readonly config: EngineConfig;
  /** Pure system prompt loaded from `prompts/question-generator.md`. */
  readonly systemPrompt: string;
  /** Optional skill snapshot whose `body` is injected into `input.skill`. */
  readonly skill?: SkillSnapshot;
  /** Pre-ingested materials to generate questions for (never read from upstream files here). */
  readonly materials: readonly SftQuestionMaterial[];
  readonly concurrency: number;
  readonly profile?: SftProfile | string;
  readonly callMaxAttempts?: number;
  readonly callRetryDelayMs?: number;
  readonly force?: boolean;
  readonly maxQuestionsPerVideo?: number;
  /** Optional per-call Pi model/thinking/maxTokens/timeout overrides. */
  readonly callOptions?: PiModelOptions;
  /** Optional injectable PiClient for unit tests. */
  readonly client?: PiClient;
  readonly logger?: Logger;
  readonly onProgress?: (message: string) => void;
}

export interface RunQuestionGenerationSummary {
  readonly runId: number;
  readonly selectedMaterials: number;
  readonly processedMaterials: number;
  readonly skippedBySha256: number;
  readonly savedQuestions: number;
  readonly skippedDuplicateQuestions: number;
  readonly generatedQuestionIds: number[];
  readonly errors: number;
  readonly integrityOk: boolean;
}

export function queryProcessedVideoIndex(
  store: DataMakerStore,
  profile?: string,
): {
  processedVideoKeys: Set<string>;
  processedSha256s: Set<string>;
} {
  const rows = store.listProcessedVideoRows(profile);
  const processedVideoKeys = new Set<string>();
  const processedSha256s = new Set<string>();
  for (const row of rows) {
    processedVideoKeys.add(extractVideoKey(row.video_id));
    processedSha256s.add(row.sha256);
  }
  return { processedVideoKeys, processedSha256s };
}

export async function runQuestionGeneration(
  options: RunQuestionGenerationOptions,
  preparedHashes?: ReadonlySet<string>,
  fromStore = false,
): Promise<RunQuestionGenerationSummary> {
  const { store, config, systemPrompt, skill, materials } = options;
  const signal = combineSignals(options.signal, store.signal);
  throwIfAborted(signal);

  const concurrency = validateConcurrency(options.concurrency);
  const callMaxAttempts = validateCallMaxAttempts(options.callMaxAttempts ?? 1);
  const callRetryDelayMs = validateCallRetryDelayMs(options.callRetryDelayMs ?? DEFAULT_CALL_RETRY_DELAY_MS);
  const force = Boolean(options.force);
  const sanitizedModel = sanitizeEngineConfig(config);
  const logger = (options.logger ?? createEnvLogger()).child({ pipeline: "sft.questions" });
  const client = options.client ?? createPiClient(config, { logger });
  const boundQuestionRole = bindRolePrompt(sftQuestionRole, systemPrompt);
  const processedSha256s = preparedHashes ?? queryProcessedVideoIndex(store, options.profile).processedSha256s;

  const runId = store.createRun({
    kind: "question_generation",
    maxAttempts: 1,
    maxTurns: 1,
    config: {
      model: sanitizedModel,
      concurrency,
      split: "train",
      ...(options.profile ? { profile: options.profile } : {}),
      ...(callMaxAttempts > 1 ? { callMaxAttempts, callRetryDelayMs } : {}),
      materialCount: materials.length,
      inputSchemaVersion: "v3-decoupled-skill-input",
    },
    prompts: { question: boundQuestionRole.systemPrompt },
    skills: skill ? [{ ...skill }] : [],
    exportPolicy: {
      format: "messages_jsonl",
      split: "train",
      training_enabled: false,
    },
  });

  const runLog = logger.child({ runId, ...(options.profile ? { profile: options.profile } : {}) });
  runLog.info("sft.questions.start", { materials: materials.length, concurrency });

  let processed = 0;
  let skippedBySha = 0;
  let savedTotal = 0;
  let skippedDupQuestions = 0;
  let errors = 0;
  const seenBatchSha256 = new Set<string>(force ? [] : processedSha256s);
  const perMaterialQuestionIds: number[][] = Array.from({ length: materials.length }, () => []);

  async function processMaterial(
    item: SftQuestionMaterial,
    index: number,
    workerSignal: AbortSignal,
  ): Promise<"processed" | "skipped" | "error"> {
    throwIfAborted(workerSignal);
    const normalizedContent = normalizeText(item.content);
    const contentSha256 = item.sha256 ?? sha256Hex(normalizedContent);

    if (!force && seenBatchSha256.has(contentSha256)) {
      skippedBySha++;
      runLog.debug("sft.questions.skip_sha", { videoId: item.videoId });
      options.onProgress?.(`[${item.videoId}] 跳过（全文指纹与已处理材料完全相同）`);
      return "skipped";
    }
    seenBatchSha256.add(contentSha256);

    const maxQuestions = options.maxQuestionsPerVideo ?? 8;
    const partCount = item.partCount ?? 1;
    const material = fromStore && item.id !== undefined && item.sha256 === sha256Hex(normalizedContent)
        && normalizedContent === item.content && item.videoId.trim() === item.videoId
      ? { id: item.id, video_id: item.videoId, content: item.content }
      : store.upsertMaterial({videoId:item.videoId,content:normalizedContent,sourcePath:item.sourcePath});

    const callId = store.startModelCall({
      runId,
      role: "question",
      materialId: material.id,
      inputRefs: {
        material: { material_id: material.id, field: "content" },
        video_id: material.video_id,
        part_count: partCount,
        max_questions: maxQuestions,
      },
    });

    let receipt: SaveReceipt | undefined;
    let lastRawOutput: string | undefined;
    try {
      const result = await runWithRetry({
        usageRef: [runId, material.id, callId],
        maxAttempts: callMaxAttempts,
        delayMs: callRetryDelayMs,
        signal: workerSignal,
        run: async () => {
          receipt = undefined;
          lastRawOutput = undefined;
          const tool = createSaveQuestionsTool(
            store,
            material.id,
            material.video_id,
            runId,
            (savedReceipt) => {
              receipt = savedReceipt;
            },
            { maxQuestions, profile: options.profile },
          );
          const guardedTool: AgentTool = {
            ...tool,
            async execute(...args) {
              throwIfAborted(workerSignal);
              const res = await tool.execute(...args);
              throwIfAborted(workerSignal);
              return res;
            },
          };
          const callRes = await callRole(
            client,
            boundQuestionRole,
            {
              videoId: material.video_id,
              partCount,
              maxQuestions,
              transcript: material.content,
              ...(skill?.body ? { skill: skill.body } : {}),
            },
            {
              ...options.callOptions,
              tools: [guardedTool],
              stopAfterToolReceipt: true,
              signal: workerSignal,
              logger: runLog.child({ videoId: material.video_id, callId }),
            },
          );
          throwIfAborted(workerSignal);
          lastRawOutput = callRes.text;
          if (!receipt) {
            throw new PublicError("model_save_tool_missing");
          }
          return callRes.text;
        },
        onRetry: (attempt, max, error, nextDelayMs) => {
          const delayText = nextDelayMs % 1000 === 0 ? `${nextDelayMs / 1000}s` : `${nextDelayMs}ms`;
          runLog.warn("sft.questions.retry", {
            videoId: material.video_id,
            callId,
            attempt,
            max,
            nextDelayMs,
            error: publicErrorMessage(error),
          });
          options.onProgress?.(
            `[${material.video_id}][question:call:${callId}] 出题调用失败（第 ${attempt}/${max} 次），${delayText} 后重试：${publicErrorMessage(error)}`,
          );
        },
      });
      throwIfAborted(workerSignal);
      const savedReceipt = receipt!;
      store.finishModelCall(callId, result);
      savedTotal += savedReceipt.saved_count;
      skippedDupQuestions += savedReceipt.skipped_count;
      perMaterialQuestionIds[index]!.push(...store.listQuestionIdsForMaterialRun(material.id, runId));
      runLog.info("sft.questions.material_done", {
        videoId: material.video_id,
        saved: savedReceipt.saved_count,
        skipped: savedReceipt.skipped_count,
      });
      options.onProgress?.(
        `[${material.video_id}] 完成（${material.content.length}字，上限${maxQuestions}题）：新增 ${savedReceipt.saved_count} 题，跳过 ${savedReceipt.skipped_count} 题`,
      );
      return "processed";
    } catch (error) {
      const rawMsg = publicErrorMessage(error);
      const finalMsg = callMaxAttempts > 1 ? `重试 ${callMaxAttempts} 次后仍失败：${rawMsg}` : rawMsg;
      if (store.getModelCallStatus(callId) === "running") {
        store.failModelCall(callId, finalMsg, { outputText: lastRawOutput ?? null });
      }
      rethrowIfAborted(error, workerSignal);
      errors++;
      runLog.error("sft.questions.material_error", { videoId: material.video_id, callId, error: finalMsg });
      options.onProgress?.(`[${material.video_id}][question:call:${callId}] 错误${callMaxAttempts > 1 ? "（已丢弃本材料）" : ""}：${finalMsg}`);
      return "error";
    }
  }

  const scheduled = materials.map((item, index) => ({ item, index }));
  if (concurrency > 1 && scheduled.length > 1) {
    // Longest-processing-time-first (LPT) launches long lectures early to reduce batch tail latency.
    scheduled.sort((a, b) => b.item.content.length - a.item.content.length || a.index - b.index);
  }

  try {
    await runConcurrentPool(scheduled, concurrency, async ({ item, index }, _slot, workerSignal) => {
      const status = await processMaterial(item, index, workerSignal);
      if (status === "processed") processed++;
    }, { signal });
    throwIfAborted(signal);
    store.finishRun(runId, processed === 0 && errors > 0 ? "error" : "completed", {
      error: errors > 0 ? `${errors} 条材料出题失败` : null,
    });
  } catch (error) {
    const message = publicErrorMessage(error);
    store.interruptOwnedRun(runId, message);
    store.finishRun(runId, isOperationAborted(error) || signal?.aborted ? "interrupted" : "error", { error: message });
    rethrowIfAborted(error, signal);
    throw toPublicError(error);
  }

  const generatedQuestionIds: number[] = [];
  const seenIds = new Set<number>();
  for (const ids of perMaterialQuestionIds) {
    for (const id of ids) {
      if (!seenIds.has(id)) {
        seenIds.add(id);
        generatedQuestionIds.push(id);
      }
    }
  }

  const summary: RunQuestionGenerationSummary = {
    runId,
    selectedMaterials: materials.length,
    processedMaterials: processed,
    skippedBySha256: skippedBySha,
    savedQuestions: savedTotal,
    skippedDuplicateQuestions: skippedDupQuestions,
    generatedQuestionIds,
    errors,
    integrityOk: store.checkIntegrity().ok,
  };
  runLog.info("sft.questions.done", {
    processedMaterials: summary.processedMaterials,
    savedQuestions: summary.savedQuestions,
    errors: summary.errors,
  });
  return summary;
}
