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
import { createCptClient, loadCptRewriteAssets, readCptEngineConfigs } from "./assets.js";
import { formatCptReviewMarkdown } from "./review.js";
import { cptJudgeRole, cptRewriteRole } from "./roles.js";
import {
  checkRewriteRules,
  cleanSourceForV0,
  DEFAULT_LONG_DOC_THRESHOLD,
  DEFAULT_WINDOW_TARGET_CHARS,
  extractContinuationContext,
  extractHeadings,
  splitIntoSemanticWindows,
  stripLeadingTitleLine,
} from "./rules.js";
import { CptStore, type CptMaterialWithTier, type CptRewriteView, type CptTier } from "./store/index.js";
import {
  ALL_CPT_VIEWS,
  buildJudgeSourceText,
  ensureDbExists,
  selectStratifiedByLength,
  validateMaxRevisions,
} from "./workflow-helpers.js";

export interface CptRewriteWorkflowOptions {
  readonly dbPath?: string;
  readonly tierCombo?: string;
  readonly view: CptRewriteView;
  readonly tiers?: readonly CptTier[];
  readonly materialIds?: readonly number[];
  readonly limit?: number;
  readonly stratified?: boolean;
  readonly seed?: number;
  readonly force?: boolean;
  readonly maxRevisions?: number;
  readonly longThreshold?: number;
  readonly windowChars?: number;
  readonly useLlmJudge?: boolean;
  readonly concurrency?: number;
  readonly callMaxAttempts?: number;
  readonly callRetryDelayMs?: number;
  readonly promptsDir?: string;
  readonly skillsDir?: string;
  readonly rewriteSkillPath?: string;
  readonly judgeSkillPath?: string;
  readonly reviewMdPath?: string;
  readonly client?: PiClient;
  readonly signal?: AbortSignal;
}

export interface CptRewriteWorkflowResult {
  readonly db: string;
  readonly runId: number;
  readonly combo: string;
  readonly tierCombo: string;
  readonly view: CptRewriteView;
  readonly tiers: CptTier[];
  readonly selectedMaterials: number;
  readonly passed: number;
  readonly dropped: number;
  readonly draftOnly: number;
  readonly errors: number;
  readonly totalWindowsProcessed: number;
  readonly reviewMd?: string;
}

function defaultTiersForView(view: CptRewriteView): CptTier[] {
  return view === "v2_notes" ? ["A"] : ["A", "B"];
}

export async function runCptRewriteWorkflow(
  options: CptRewriteWorkflowOptions,
): Promise<CptRewriteWorkflowResult> {
  const dbPath = resolve(options.dbPath ?? DEFAULT_CPT_DB);
  ensureDbExists(dbPath);

  const view = options.view;
  if (!ALL_CPT_VIEWS.includes(view)) {
    throw new Error(`未知 CPT 视角：${String(view)}（可选：${ALL_CPT_VIEWS.join(", ")}）`);
  }
  const tiers: CptTier[] =
    options.tiers && options.tiers.length > 0 ? [...options.tiers] : defaultTiersForView(view);
  const maxRevisions = validateMaxRevisions(options.maxRevisions ?? 2);
  const concurrency = validateConcurrency(options.concurrency ?? 6);
  const retry = resolveCallRetry(options);
  const longThreshold = options.longThreshold ?? DEFAULT_LONG_DOC_THRESHOLD;
  const windowChars = options.windowChars ?? DEFAULT_WINDOW_TARGET_CHARS;
  const useLlmJudge = options.useLlmJudge ?? true;
  const seed = options.seed ?? 42;

  if (options.reviewMdPath !== undefined) {
    resolveAndValidateOutputPlan(
      { reviewMdPath: options.reviewMdPath },
      protectedDatabaseFiles(dbPath),
    );
  }

  const isLlmView = view !== "v0_source";
  const assets = isLlmView
    ? await loadCptRewriteAssets({
        view,
        promptsDir: options.promptsDir,
        skillsDir: options.skillsDir,
        rewriteSkillPath: options.rewriteSkillPath,
        judgeSkillPath: options.judgeSkillPath,
        useLlmJudge,
      })
    : undefined;

  const engineConfigs = isLlmView && !options.client ? readCptEngineConfigs() : undefined;
  const client = isLlmView ? options.client ?? createCptClient(engineConfigs!) : undefined;
  const boundRewriteRole = assets
    ? bindRolePrompt(cptRewriteRole, assets.prompts.rewrite, [assets.skills.rewrite])
    : undefined;
  const boundJudgeRole =
    assets && assets.prompts.judge
      ? bindRolePrompt(
          cptJudgeRole,
          assets.prompts.judge,
          assets.skills.judge ? [assets.skills.judge] : [],
        )
      : undefined;

  const combo = cptCombo(view, assets?.prompts ?? {}, assets?.skills ?? {});
  const store = new CptStore(dbPath);
  let runId = 0;
  try {
    const signal = combineSignals(options.signal, store.signal);
    throwIfAborted(signal);
    store.recoverInterruptedRuns();

    const tierCombo = store.resolveTierCombo(options.tierCombo);
    const rawPending = options.force
      ? store.listTieredMaterials({ tierCombo, tiers })
      : store.listMaterialsPendingRewrite({ tierCombo, view, tiers, combo });
    const materialIdSet =
      options.materialIds && options.materialIds.length > 0
        ? new Set(options.materialIds)
        : undefined;
    const pending = materialIdSet
      ? rawPending.filter((item) => materialIdSet.has(item.material.id))
      : rawPending;
    const selected: CptMaterialWithTier[] =
      options.limit !== undefined
        ? options.stratified
          ? selectStratifiedByLength(pending, options.limit, seed, {
              charCount: (item) => item.material.char_count,
              clusterId: (item) => item.material.cluster_id,
            })
          : pending.slice(0, options.limit)
        : pending;

    runId = store.createRun({
      kind: "rewrite",
      config: {
        combo,
        tierCombo,
        view,
        tiers,
        limit: options.limit ?? null,
        stratified: Boolean(options.stratified),
        seed,
        maxRevisions,
        longThreshold,
        windowChars,
        useLlmJudge: isLlmView ? useLlmJudge : false,
        concurrency,
        writerModel: isLlmView ? engineConfigs?.writer.endpoint.modelId ?? "injected" : "deterministic",
        judgeModel: isLlmView && useLlmJudge ? engineConfigs?.judge.endpoint.modelId ?? "injected" : null,
      },
      prompts: {
        ...(boundRewriteRole ? { rewrite: boundRewriteRole.promptSha256 } : {}),
        ...(boundJudgeRole ? { judge: boundJudgeRole.promptSha256 } : {}),
      },
      skills: [
        ...(assets ? [assets.skills.rewrite.sha256] : []),
        ...(assets?.skills.judge ? [assets.skills.judge.sha256] : []),
      ],
    });

    const counts = { passed: 0, dropped: 0, draftOnly: 0, errors: 0 };
    let totalWindowsProcessed = 0;

    if (!isLlmView) {
      for (const item of selected) {
        throwIfAborted(signal);
        const cleaned = cleanSourceForV0(item.material, item.series);
        const ruleResult = checkRewriteRules({
          view: "v0_source",
          sourceChars: item.material.char_count,
          outputText: cleaned,
          windowCount: 1,
        });
        const attemptNo = store.getNextRewriteAttemptNo(item.material.id, "v0_source");
        store.createRewrite({
          materialId: item.material.id,
          runId,
          view: "v0_source",
          attemptNo,
          status: ruleResult.passed ? "pass" : "drop",
          content: cleaned,
          ruleChecks: { ...ruleResult.metrics, issues: ruleResult.issues, passed: ruleResult.passed },
        });
        totalWindowsProcessed += 1;
        if (ruleResult.passed) counts.passed++;
        else counts.dropped++;
      }
    } else {
      const call = createCptCaller(store, runId, client!, retry);
      await runConcurrentPool(
        selected,
        concurrency,
        async (item, _idx, workerSignal) => {
          throwIfAborted(workerSignal);
          const { material, series } = item;
          const windows = splitIntoSemanticWindows(material.content, {
            longThreshold,
            targetWindowChars: windowChars,
          });
          const sourceBodyChars = stripLeadingTitleLine(material.content).length;
          const judgeSource = buildJudgeSourceText(material.content);

          await runRevisions(counts, maxRevisions, workerSignal, async (rev, previous) => {
            // Short revisions can be rewritten in one pass even if the source was split.
            const previousLength = previous?.previousOutput.length ?? 0;
            const combine = windows.length > 1 && previousLength > 0 && previousLength <= 28_000;
            const parts = combine ? [{ index: 1, total: 1, text: judgeSource }] : windows;
            const outputs: string[] = [];
            for (const win of parts) {
              throwIfAborted(workerSignal);
              const context = outputs.length ? extractContinuationContext(outputs.at(-1)!) : undefined;
              const position = { windowIndex: win.index, totalWindows: win.total };
              const text = await call(boundRewriteRole!, {
                view,
                title: material.title,
                series,
                uploadDate: material.upload_date,
                ...position,
                ...(context ? { previousContext: context } : {}),
                sourceText: win.text,
                ...(previous && { previousOutput: parts.length === 1 ? previous.previousOutput : "", feedback: previous.feedback }),
                skill: assets!.skills.rewrite.body,
              }, {
                role: "rewrite",
                materialId: material.id,
                inputRefs: { view, rev, ...position, videoId: material.video_id },
              }, workerSignal);
              outputs.push(text);
              totalWindowsProcessed++;
            }

            const draft = outputs.join("\n\n");
            const { passed, issues, metrics } = checkRewriteRules({
              view, sourceChars: sourceBodyChars, outputText: draft, windowCount: windows.length,
            });
            const ruleFeedback = passed ? undefined :
              `以下硬性规则未通过，请修复后输出完整新版：\n${issues.map((i) => `- ${i}`).join("\n")}`;
            const rewriteId = store.createRewrite({
              materialId: material.id,
              runId,
              view,
              attemptNo: store.getNextRewriteAttemptNo(material.id, view),
              status: passed ? "draft" : rev >= maxRevisions ? "drop" : "revise",
              content: draft,
              ruleChecks: { ...metrics, issues, passed },
              judgeFeedback: ruleFeedback,
            });
            if (ruleFeedback) return { previousOutput: draft, feedback: ruleFeedback };
            if (!useLlmJudge || !boundJudgeRole) return "draft";

            const review = await call(boundJudgeRole, {
              view,
              title: material.title,
              sourceText: judgeSource,
              candidateText: draft,
              ruleMetrics: metrics,
              skill: assets!.skills.judge?.body,
            }, {
              role: "judge",
              materialId: material.id,
              rewriteId,
              inputRefs: { view, rev, videoId: material.video_id },
            }, workerSignal);
            store.recordRewriteJudge({
              rewriteId, verdict: review.decision, issues: review.issues, feedback: review.feedback,
            });
            return review.decision === "revise" ? { previousOutput: draft, feedback: review.feedback } : review.decision;
          });
        },
        { signal },
      );
    }

    store.finishRun(runId, "completed");

    let reviewMd: string | undefined;
    if (options.reviewMdPath !== undefined) {
      const rows = store.listRewritesForReview({
        tierCombo,
        views: [view],
        runId,
        statuses: counts.passed > 0 ? ["pass"] : undefined,
        limit: Math.max(20, selected.length),
      });
      reviewMd = await writeOutputFile(
        nonEmpty(options.reviewMdPath, "--review-md"),
        formatCptReviewMarkdown(rows, { title: `CPT Pilot 人工盲审稿（${view}，run #${runId}）` }),
      );
    }

    return {
      db: dbPath,
      runId,
      combo,
      tierCombo,
      view,
      tiers,
      selectedMaterials: selected.length,
      ...counts,
      totalWindowsProcessed,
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
