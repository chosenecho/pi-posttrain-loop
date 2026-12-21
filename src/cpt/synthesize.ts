import { cptCombo } from "./workflow-helpers.js";
import { resolve } from "node:path";
import type { PiClient } from "../engine/index.js";
import { combineSignals, isOperationAborted, throwIfAborted } from "../shared/cancellation.js";
import { writeOutputFile } from "../shared/cli-helpers.js";
import { runConcurrentPool } from "../shared/concurrency.js";
import { protectedDatabaseFiles, resolveAndValidateOutputPlan } from "../shared/output-plan.js";
import { DEFAULT_CPT_DB } from "../shared/paths.js";
import { bindRolePrompt } from "../shared/prompt-loader.js";
import { publicErrorMessage, toPublicError } from "../shared/public-error.js";
import { resolveCallRetry } from "../shared/retry.js";
import { createCptCaller, runRevisions } from "./generation.js";
import { nonEmpty, validateConcurrency } from "../shared/schema.js";
import { createCptClient, loadCptSynthesizeAssets, readCptEngineConfigs } from "./assets.js";
import { DEFAULT_HELDOUT_RATIO, DEFAULT_HELDOUT_SALT, isClusterHeldout, validateHoldoutRatio } from "./holdout.js";
import { formatCptSynthesisReviewMarkdown } from "./review.js";
import { cptJudgeRole, cptSynthesizeRole } from "./roles.js";
import { checkRewriteRules } from "./rules.js";
import { CptStore, type CptArtifactStatus, type CptPassedRewriteWithMaterial } from "./store/index.js";
import { buildJudgeSourceText, ensureDbExists, validateMaxRevisions } from "./workflow-helpers.js";

export const DEFAULT_SYNTHESIS_MIN_SOURCES = 3;
export const DEFAULT_SYNTHESIS_MAX_SOURCES = 6;
export const DEFAULT_SYNTHESIS_MAX_INPUT_CHARS = 24_000;

export interface SynthesisTopicPlan {
  readonly topicKey: string;
  readonly topicTitle: string;
  readonly sources: readonly CptPassedRewriteWithMaterial[];
  readonly totalNotesChars: number;
}

function normalizeTopicKey(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase();
}

function pickSpreadAcrossChronology<T>(sorted: readonly T[], maxCount: number): T[] {
  if (sorted.length <= maxCount) return [...sorted];
  if (maxCount <= 1) return [sorted[0]!];
  const out: T[] = [];
  for (let i = 0; i < maxCount; i++) {
    const idx = Math.round((i * (sorted.length - 1)) / (maxCount - 1));
    out.push(sorted[idx]!);
  }
  return out;
}

/**
 * Purely DB-driven topic clustering over passed Tier-A `v2_notes` (`material_tiers.topics_json`).
 * Never reads external eval theme files; deduplicates by `cluster_id` and optionally excludes
 * heldout clusters upfront so synthesis tokens are not wasted on records excluded at export time.
 */
export function planSynthesisTopics(
  items: readonly CptPassedRewriteWithMaterial[],
  options: {
    minSources?: number;
    maxSources?: number;
    maxInputChars?: number;
    excludeHeldout?: boolean;
    heldoutRatio?: number;
    heldoutSalt?: string;
    skipTopicKeys?: ReadonlySet<string>;
  } = {},
): SynthesisTopicPlan[] {
  const minSources = options.minSources ?? DEFAULT_SYNTHESIS_MIN_SOURCES;
  const maxSources = options.maxSources ?? DEFAULT_SYNTHESIS_MAX_SOURCES;
  const maxInputChars = options.maxInputChars ?? DEFAULT_SYNTHESIS_MAX_INPUT_CHARS;
  const excludeHeldout = options.excludeHeldout ?? true;
  const heldoutRatio = validateHoldoutRatio(options.heldoutRatio ?? DEFAULT_HELDOUT_RATIO);
  const heldoutSalt = options.heldoutSalt ?? DEFAULT_HELDOUT_SALT;

  if (!Number.isSafeInteger(minSources) || minSources < 2 || minSources > 12) {
    throw new Error("--min-sources 必须是 2–12 的整数");
  }
  if (!Number.isSafeInteger(maxSources) || maxSources < minSources || maxSources > 12) {
    throw new Error("--max-sources 必须是 >= minSources 且 <= 12 的整数");
  }

  const byTopic = new Map<string, { title: string; byCluster: Map<string, CptPassedRewriteWithMaterial> }>();

  for (const item of items) {
    if (item.tier !== "A") continue;
    if (
      excludeHeldout &&
      isClusterHeldout(item.material.cluster_id, { ratio: heldoutRatio, salt: heldoutSalt })
    ) {
      continue;
    }
    for (const rawTopic of item.topics) {
      const trimmed = rawTopic.trim();
      if (!trimmed) continue;
      const key = normalizeTopicKey(trimmed);
      if (options.skipTopicKeys?.has(key)) continue;
      let bucket = byTopic.get(key);
      if (!bucket) {
        bucket = { title: trimmed, byCluster: new Map() };
        byTopic.set(key, bucket);
      }
      if (!bucket.byCluster.has(item.material.cluster_id)) {
        bucket.byCluster.set(item.material.cluster_id, item);
      }
    }
  }

  const plans: SynthesisTopicPlan[] = [];
  for (const [topicKey, bucket] of byTopic.entries()) {
    if (bucket.byCluster.size < minSources) continue;
    const sorted = [...bucket.byCluster.values()].sort((a, b) => {
      const da = a.material.upload_date ?? "9999-99-99";
      const db = b.material.upload_date ?? "9999-99-99";
      if (da !== db) return da.localeCompare(db);
      return a.material.id - b.material.id;
    });
    const picked = pickSpreadAcrossChronology(sorted, maxSources);
    const trimmed: CptPassedRewriteWithMaterial[] = [];
    let totalNotesChars = 0;
    for (const candidate of picked) {
      if (trimmed.length >= minSources && totalNotesChars + candidate.rewrite.char_count > maxInputChars) {
        continue;
      }
      trimmed.push(candidate);
      totalNotesChars += candidate.rewrite.char_count;
    }
    if (trimmed.length < minSources) continue;
    plans.push({
      topicKey,
      topicTitle: bucket.title,
      sources: trimmed,
      totalNotesChars,
    });
  }

  return plans.sort((a, b) => {
    if (b.sources.length !== a.sources.length) return b.sources.length - a.sources.length;
    return a.topicKey.localeCompare(b.topicKey);
  });
}

export interface CptSynthesizeWorkflowOptions {
  readonly dbPath?: string;
  readonly tierCombo?: string;
  readonly limit?: number;
  readonly minSources?: number;
  readonly maxSources?: number;
  readonly maxInputChars?: number;
  readonly excludeHeldout?: boolean;
  readonly heldoutRatio?: number;
  readonly heldoutSalt?: string;
  readonly force?: boolean;
  readonly dryRun?: boolean;
  readonly maxRevisions?: number;
  readonly useLlmJudge?: boolean;
  readonly topics?: readonly string[];
  readonly concurrency?: number;
  readonly callMaxAttempts?: number;
  readonly callRetryDelayMs?: number;
  readonly promptsDir?: string;
  readonly skillsDir?: string;
  readonly notesCombo?: string;
  readonly synthesizeSkillPath?: string;
  readonly judgeSkillPath?: string;
  readonly reviewMdPath?: string;
  readonly client?: PiClient;
  readonly signal?: AbortSignal;
}

export interface CptSynthesizeWorkflowResult {
  readonly db: string;
  readonly dryRun: boolean;
  readonly runId: number | null;
  readonly combo: string;
  readonly tierCombo: string;
  readonly candidateTopics: number;
  readonly selectedTopics: number;
  readonly passed: number;
  readonly dropped: number;
  readonly draftOnly: number;
  readonly errors: number;
  readonly plans: Array<{
    readonly topicKey: string;
    readonly topicTitle: string;
    readonly sourceCount: number;
    readonly totalNotesChars: number;
    readonly sourceTitles: string[];
  }>;
  readonly reviewMd?: string;
}

function buildSynthesisSourceBundle(plan: SynthesisTopicPlan): string {
  return plan.sources
    .map(
      (s, i) =>
        `### 源笔记 ${i + 1}：${s.material.title}${s.material.upload_date ? `（${s.material.upload_date}）` : ""}\n\n${s.rewrite.content}`,
    )
    .join("\n\n---\n\n");
}

export async function runCptSynthesizeWorkflow(
  options: CptSynthesizeWorkflowOptions = {},
): Promise<CptSynthesizeWorkflowResult> {
  const dbPath = resolve(options.dbPath ?? DEFAULT_CPT_DB);
  ensureDbExists(dbPath);
  const dryRun = Boolean(options.dryRun);
  const useLlmJudge = options.useLlmJudge ?? true;
  const maxRevisions = validateMaxRevisions(options.maxRevisions ?? 2);
  const concurrency = validateConcurrency(options.concurrency ?? 4);
  const retry = resolveCallRetry(options);
  const excludeHeldout = options.excludeHeldout ?? true;
  const heldoutRatio = validateHoldoutRatio(options.heldoutRatio ?? DEFAULT_HELDOUT_RATIO);
  const heldoutSalt = options.heldoutSalt ?? DEFAULT_HELDOUT_SALT;

  if (options.reviewMdPath !== undefined) {
    resolveAndValidateOutputPlan(
      { reviewMdPath: nonEmpty(options.reviewMdPath, "--review-md") },
      protectedDatabaseFiles(dbPath),
    );
  }

  const assets = await loadCptSynthesizeAssets({
    promptsDir: options.promptsDir,
    skillsDir: options.skillsDir,
    synthesizeSkillPath: options.synthesizeSkillPath,
    judgeSkillPath: options.judgeSkillPath,
    useLlmJudge,
  });
  const combo = cptCombo("v3_synthesis", assets.prompts, assets.skills, options.notesCombo);
  const readStore = new CptStore(dbPath, { readOnly: true });
  let tierCombo: string;
  let allPlans: SynthesisTopicPlan[];
  try {
    tierCombo = readStore.resolveTierCombo(options.tierCombo);
    const passedNotes = readStore.listPassedRewrites({ tierCombo, combo: options.notesCombo, views: ["v2_notes"], tiers: ["A"] });
    const skipTopicKeys = options.force ? undefined : readStore.listPassedSynthesisTopicKeys(combo, tierCombo);
    allPlans = planSynthesisTopics(passedNotes, {
      minSources: options.minSources,
      maxSources: options.maxSources,
      maxInputChars: options.maxInputChars,
      excludeHeldout,
      heldoutRatio,
      heldoutSalt,
      skipTopicKeys,
    });
  } finally {
    readStore.close();
  }

  const topicFilter =
    options.topics && options.topics.length > 0
      ? new Set(options.topics.map((t) => normalizeTopicKey(t)))
      : undefined;
  const filteredPlans = topicFilter
    ? allPlans.filter((p) => topicFilter.has(p.topicKey))
    : allPlans;
  const selected =
    options.limit !== undefined ? filteredPlans.slice(0, options.limit) : filteredPlans;
  const planSummaries = selected.map((p) => ({
    topicKey: p.topicKey,
    topicTitle: p.topicTitle,
    sourceCount: p.sources.length,
    totalNotesChars: p.totalNotesChars,
    sourceTitles: p.sources.map((s) => s.material.title),
  }));

  if (dryRun || selected.length === 0) {
    return {
      db: dbPath,
      dryRun,
      runId: null,
      combo,
      tierCombo,
      candidateTopics: allPlans.length,
      selectedTopics: selected.length,
      passed: 0,
      dropped: 0,
      draftOnly: 0,
      errors: 0,
      plans: planSummaries,
    };
  }

  const engineConfigs = options.client ? undefined : readCptEngineConfigs();
  const client = options.client ?? createCptClient(engineConfigs!);
  const boundSynthRole = bindRolePrompt(cptSynthesizeRole, assets.prompts.synthesize, [assets.skills.synthesize]);
  const boundJudgeRole = assets.prompts.judge
    ? bindRolePrompt(cptJudgeRole, assets.prompts.judge, assets.skills.judge ? [assets.skills.judge] : [])
    : undefined;

  const store = new CptStore(dbPath);
  let runId = 0;
  const reviewEntries: Array<{
    synthesisId: number;
    topicKey: string;
    topicTitle: string;
    status: CptArtifactStatus;
    sourceTitles: string[];
    content: string;
    judgeVerdict: string | null;
  }> = [];

  try {
    const signal = combineSignals(options.signal, store.signal);
    throwIfAborted(signal);
    store.recoverInterruptedRuns();

    runId = store.createRun({
      kind: "synthesize",
      config: {
        combo,
        tierCombo,
        notesCombo: options.notesCombo,
        minSources: options.minSources ?? DEFAULT_SYNTHESIS_MIN_SOURCES,
        maxSources: options.maxSources ?? DEFAULT_SYNTHESIS_MAX_SOURCES,
        maxInputChars: options.maxInputChars ?? DEFAULT_SYNTHESIS_MAX_INPUT_CHARS,
        excludeHeldout,
        heldoutRatio,
        heldoutSalt,
        limit: options.limit ?? null,
        force: Boolean(options.force),
        maxRevisions,
        useLlmJudge,
        concurrency,
        writerModel: engineConfigs?.writer.endpoint.modelId ?? "injected",
        judgeModel: useLlmJudge ? engineConfigs?.judge.endpoint.modelId ?? "injected" : null,
      },
      prompts: {
        synthesize: boundSynthRole.promptSha256,
        ...(boundJudgeRole ? { judge: boundJudgeRole.promptSha256 } : {}),
      },
      skills: [assets.skills.synthesize.sha256, ...(assets.skills.judge ? [assets.skills.judge.sha256] : [])],
    });

    const counts = { passed: 0, dropped: 0, draftOnly: 0, errors: 0 };

    const call = createCptCaller(store, runId, client, retry);
    await runConcurrentPool(
      selected,
      concurrency,
      async (plan, _idx, workerSignal) => {
        throwIfAborted(workerSignal);
        const sourceMaterialIds = plan.sources.map((s) => s.material.id);
        const sourceTitles = plan.sources.map((s) => s.material.title);
        const sourceBundle = buildSynthesisSourceBundle(plan);
        const judgeSource = buildJudgeSourceText(sourceBundle);

        const { topicKey, topicTitle } = plan;
        const sources = plan.sources.map(({ material, series, topics, rewrite }) => ({
          title: material.title, series, uploadDate: material.upload_date, topics, notes: rewrite.content,
        }));

        await runRevisions(counts, maxRevisions, workerSignal, async (rev, previous) => {
          const draft = await call(boundSynthRole, {
            topicKey, topicTitle, sources, ...previous, skill: assets.skills.synthesize.body,
          }, {
            role: "synthesize", sourceMaterialIds, inputRefs: { topicKey, rev, sourceMaterialIds },
          }, workerSignal);

          // Synthesis uses note rules for diagnostics only. The judge decides the verdict.
          const { metrics } = checkRewriteRules({
            view: "v2_notes",
            sourceChars: plan.totalNotesChars,
            outputText: draft,
            windowCount: sources.length,
          });
          const synthesisId = store.createSynthesis({
            runId, topicKey, topicTitle,
            attemptNo: store.getNextSynthesisAttemptNo(topicKey),
            status: "draft",
            content: draft,
            sourceMaterialIds,
            ruleChecks: { ...metrics, sourceCount: sources.length },
          });

          const entry = { synthesisId, topicKey, topicTitle, sourceTitles, content: draft };
          if (!useLlmJudge || !boundJudgeRole) {
            reviewEntries.push({ ...entry, status: "draft", judgeVerdict: null });
            return "draft";
          }
          const review = await call(boundJudgeRole, {
            view: "v3_synthesis",
            title: topicTitle,
            sourceText: judgeSource,
            candidateText: draft,
            ruleMetrics: metrics,
            skill: assets.skills.judge?.body,
          }, {
            role: "judge", synthesisId, sourceMaterialIds, inputRefs: { view: "v3_synthesis", topicKey, rev },
          }, workerSignal);
          store.recordSynthesisJudge({
            synthesisId, verdict: review.decision, issues: review.issues, feedback: review.feedback,
          });
          if (review.decision === "pass") {
            reviewEntries.push({ ...entry, status: "pass", judgeVerdict: "pass" });
          }
          return review.decision === "revise" ? { previousOutput: draft, feedback: review.feedback } : review.decision;
        });
      },
      { signal },
    );

    store.finishRun(runId, "completed");

    let reviewMd: string | undefined;
    if (options.reviewMdPath !== undefined) {
      reviewMd = await writeOutputFile(
        nonEmpty(options.reviewMdPath, "--review-md"),
        formatCptSynthesisReviewMarkdown(reviewEntries, {
          title: `CPT 跨篇主题综述盲审稿（v3_synthesis，run #${runId}）`,
        }),
      );
    }

    return {
      db: dbPath,
      dryRun: false,
      runId,
      combo,
      tierCombo,
      candidateTopics: allPlans.length,
      selectedTopics: selected.length,
      ...counts,
      plans: planSummaries,
      ...(reviewMd ? { reviewMd } : {}),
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
