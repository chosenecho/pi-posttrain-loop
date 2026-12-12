import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { callRole, type PiClient } from "../engine/index.js";
import { combineSignals, isOperationAborted, rethrowIfAborted, throwIfAborted } from "../shared/cancellation.js";
import { runConcurrentPool } from "../shared/concurrency.js";
import { DEFAULT_CPT_DB } from "../shared/paths.js";
import { bindRolePrompt } from "../shared/prompt-loader.js";
import { publicErrorMessage, toPublicError } from "../shared/public-error.js";
import {
  DEFAULT_CALL_MAX_ATTEMPTS,
  DEFAULT_CALL_RETRY_DELAY_MS,
  runWithRetry,
  validateCallMaxAttempts,
  validateCallRetryDelayMs,
} from "../shared/retry.js";
import { validateConcurrency } from "../shared/schema.js";
import { createCptClient, loadCptTierAssets, readCptEngineConfigs } from "./assets.js";
import { cptTierRole } from "./roles.js";
import { buildTierExcerpt, evaluateTierRules, extractHeadings } from "./rules.js";
import { CptStore, type CptMaterialRecord, type CptStatusSummary, type CptTier } from "./store/index.js";
import { ensureDbExists, selectStratifiedByLength } from "./workflow-helpers.js";

export interface CptStatusWorkflowResult {
  readonly db: string;
  readonly exists: boolean;
  readonly summary?: CptStatusSummary;
}

export function getCptStatusWorkflow(options: { dbPath?: string } = {}): CptStatusWorkflowResult {
  const db = resolve(options.dbPath ?? DEFAULT_CPT_DB);
  if (!existsSync(db)) {
    return { db, exists: false };
  }
  const store = new CptStore(db, { readOnly: true });
  try {
    return { db, exists: true, summary: store.getSummary() };
  } finally {
    store.close();
  }
}

export interface CptTierWorkflowOptions {
  readonly dbPath?: string;
  readonly limit?: number;
  readonly stratified?: boolean;
  readonly seed?: number;
  readonly onlyUntiered?: boolean;
  readonly rulesOnly?: boolean;
  readonly concurrency?: number;
  readonly callMaxAttempts?: number;
  readonly callRetryDelayMs?: number;
  readonly promptsDir?: string;
  readonly skillsDir?: string;
  readonly tierSkillPath?: string;
  readonly client?: PiClient;
  readonly signal?: AbortSignal;
}

export interface CptTierWorkflowResult {
  readonly db: string;
  readonly runId: number;
  readonly selectedMaterials: number;
  readonly ruleDropped: number;
  readonly llmTiered: number;
  readonly skippedForLlm: number;
  readonly errors: number;
  readonly byTier: Record<CptTier, number>;
}

export async function runCptTierWorkflow(
  options: CptTierWorkflowOptions = {},
): Promise<CptTierWorkflowResult> {
  const dbPath = resolve(options.dbPath ?? DEFAULT_CPT_DB);
  ensureDbExists(dbPath);

  const concurrency = validateConcurrency(options.concurrency ?? 10);
  const callMaxAttempts = validateCallMaxAttempts(options.callMaxAttempts ?? DEFAULT_CALL_MAX_ATTEMPTS);
  const callRetryDelayMs = validateCallRetryDelayMs(options.callRetryDelayMs ?? DEFAULT_CALL_RETRY_DELAY_MS);
  const rulesOnly = Boolean(options.rulesOnly);
  const onlyUntiered = options.onlyUntiered ?? true;
  const seed = options.seed ?? 42;

  const assets = rulesOnly
    ? undefined
    : await loadCptTierAssets({
        promptsDir: options.promptsDir,
        skillsDir: options.skillsDir,
        tierSkillPath: options.tierSkillPath,
      });

  const engineConfigs = rulesOnly || options.client ? undefined : readCptEngineConfigs();
  const client = rulesOnly ? undefined : options.client ?? createCptClient(engineConfigs!);
  const boundTierRole = assets ? bindRolePrompt(cptTierRole, assets.prompt, [assets.skill]) : undefined;

  const store = new CptStore(dbPath);
  let runId = 0;
  try {
    const signal = combineSignals(options.signal, store.signal);
    throwIfAborted(signal);
    store.recoverInterruptedRuns();

    const candidates = store.listMaterials({ untieredOnly: onlyUntiered });
    const selected: CptMaterialRecord[] =
      options.limit !== undefined
        ? options.stratified
          ? selectStratifiedByLength(candidates, options.limit, seed, {
              charCount: (m) => m.char_count,
              clusterId: (m) => m.cluster_id,
            })
          : candidates.slice(0, options.limit)
        : candidates;

    runId = store.createRun({
      kind: "tier",
      config: {
        limit: options.limit ?? null,
        stratified: Boolean(options.stratified),
        seed,
        onlyUntiered,
        rulesOnly,
        concurrency,
        model: engineConfigs?.writer.endpoint.modelId ?? "injected",
      },
      prompts: boundTierRole ? { tier: boundTierRole.promptSha256 } : {},
      skills: assets ? [assets.skill.sha256] : [],
    });

    let ruleDropped = 0;
    let llmTiered = 0;
    let skippedForLlm = 0;
    let errors = 0;
    const byTier: Record<CptTier, number> = { A: 0, B: 0, drop: 0 };

    const llmQueue: Array<{ material: CptMaterialRecord; ruleEval: ReturnType<typeof evaluateTierRules> }> = [];

    for (const material of selected) {
      const ruleEval = evaluateTierRules(material);
      if (ruleEval.autoDrop) {
        store.upsertMaterialTier({
          materialId: material.id,
          runId,
          tier: "drop",
          series: ruleEval.seriesHint,
          topics: [],
          reason: ruleEval.reason!,
          ruleFlags: {
            autoDrop: true,
            matchedRules: ruleEval.matchedRules,
            nonWsChars: ruleEval.nonWsChars,
          },
        });
        ruleDropped++;
        byTier.drop++;
      } else if (rulesOnly) {
        skippedForLlm++;
      } else {
        llmQueue.push({ material, ruleEval });
      }
    }

    if (!rulesOnly && llmQueue.length > 0) {
      await runConcurrentPool(
        llmQueue,
        concurrency,
        async ({ material, ruleEval }, _idx, workerSignal) => {
          throwIfAborted(workerSignal);
          try {
            const decision = await runWithRetry({
              usageRef: [runId, material.id],
              maxAttempts: callMaxAttempts,
              delayMs: callRetryDelayMs,
              signal: workerSignal,
              run: async (_attempt, attemptSignal) => {
                const callId = store.startModelCall({
                  runId,
                  role: "tier",
                  materialId: material.id,
                  inputRefs: { videoId: material.video_id, charCount: material.char_count },
                });
                try {
                  const res = await callRole(
                    client!,
                    boundTierRole!,
                    {
                      title: material.title,
                      uploadDate: material.upload_date,
                      charCount: material.char_count,
                      partCount: material.part_count,
                      seriesHint: ruleEval.seriesHint,
                      headings: extractHeadings(material.content),
                      contentExcerpt: buildTierExcerpt(material.content),
                      skill: assets!.skill.body,
                    },
                    { signal: attemptSignal },
                  );
                  const parsed = boundTierRole!.parse(res.text, {
                    title: material.title,
                    uploadDate: material.upload_date,
                    charCount: material.char_count,
                    partCount: material.part_count,
                    seriesHint: ruleEval.seriesHint,
                    headings: [],
                    contentExcerpt: "",
                  });
                  store.finishModelCall(callId, "completed", res.text);
                  return parsed;
                } catch (err) {
                  const status = isOperationAborted(err) || attemptSignal?.aborted ? "interrupted" : "error";
                  store.finishModelCall(callId, status, null, publicErrorMessage(toPublicError(err)));
                  throw err;
                }
              },
            });

            store.upsertMaterialTier({
              materialId: material.id,
              runId,
              tier: decision.tier,
              series: decision.series ?? ruleEval.seriesHint,
              topics: decision.topics,
              reason: decision.reason,
              ruleFlags: {
                autoDrop: false,
                nonWsChars: ruleEval.nonWsChars,
                seriesHint: ruleEval.seriesHint,
              },
            });
            llmTiered++;
            byTier[decision.tier]++;
          } catch (err) {
            rethrowIfAborted(err, workerSignal);
            errors++;
          }
        },
        { signal },
      );
    }

    store.finishRun(runId, "completed");
    return {
      db: dbPath,
      runId,
      selectedMaterials: selected.length,
      ruleDropped,
      llmTiered,
      skippedForLlm,
      errors,
      byTier,
    };
  } catch (err) {
    if (runId > 0) {
      const status = isOperationAborted(err) || options.signal?.aborted ? "interrupted" : "error";
      store.finishRun(runId, status, publicErrorMessage(toPublicError(err)));
    }
    throw err;
  } finally {
    store.close();
  }
}
