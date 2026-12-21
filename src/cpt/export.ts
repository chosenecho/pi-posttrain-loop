import { resolve } from "node:path";
import { combineSignals, throwIfAborted } from "../shared/cancellation.js";
import { protectedDatabaseFiles, resolveAndValidateOutputPlan } from "../shared/output-plan.js";
import { publishOutputFiles } from "../shared/output-publication.js";
import { DEFAULT_CPT_DB } from "../shared/paths.js";
import { nonEmpty } from "../shared/schema.js";
import { createSeededRng, sha256Hex, shuffleInPlace } from "../shared/utils.js";
import {
  assertNoHoldoutLeakage,
  DEFAULT_HELDOUT_RATIO,
  DEFAULT_HELDOUT_SALT,
  isClusterHeldout,
  validateHoldoutRatio,
} from "./holdout.js";
import { DEFAULT_V0_EXPORT_MAX_CHARS, estimateTokens, splitV0ForExport } from "./rules.js";
import { CptStore, type CptRewriteView, type CptTier } from "./store/index.js";
import { ALL_CPT_VIEWS, ensureDbExists } from "./workflow-helpers.js";

export interface CptExportSampleLine {
  readonly text: string;
  readonly source: "weimingzi";
  readonly view: CptRewriteView | "v3_synthesis";
  readonly tier: CptTier | null;
  readonly video_id: string | null;
  readonly cluster_id: string | null;
  readonly est_tokens: number;
  readonly segment?: string;
}

export interface CptExportWorkflowOptions {
  readonly dbPath?: string;
  readonly tierCombo?: string;
  readonly outPath?: string;
  readonly heldoutOutPath?: string | null;
  readonly manifestPath?: string;
  readonly views?: readonly CptRewriteView[];
  readonly combo?: string;
  readonly includeSyntheses?: boolean;
  readonly heldoutRatio?: number;
  readonly heldoutSalt?: string;
  readonly v0MaxChars?: number;
  readonly shuffle?: boolean;
  readonly seed?: number;
  readonly signal?: AbortSignal;
}

export interface CptExportWorkflowResult {
  readonly db: string;
  readonly trainOut: string;
  readonly heldoutOut: string | null;
  readonly manifestOut: string;
  readonly trainRecords: number;
  readonly trainChars: number;
  readonly trainEstTokens: number;
  readonly heldoutRecords: number;
  readonly heldoutChars: number;
  readonly heldoutEstTokens: number;
  readonly trainClusters: number;
  readonly heldoutClusters: number;
  readonly excludedSynthesesByHoldout: number;
  readonly byView: Record<string, { records: number; chars: number; estTokens: number }>;
  readonly framework: "ms-swift";
  readonly exportRunId: number;
  readonly heldoutExportRunId: number | null;
}

const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\uFEFF]/g;
const V0_PART_MARKER_RE = /^##\s*P\d{2}\s*$/gm;

function cleanExportText(text: string, view: CptRewriteView | "v3_synthesis"): string {
  let cleaned = text.replace(ZERO_WIDTH_RE, "");
  if (view === "v0_source") {
    cleaned = cleaned.replace(V0_PART_MARKER_RE, "").replace(/\n{3,}/g, "\n\n");
  }
  return cleaned.trim();
}

export async function runCptExportWorkflow(
  options: CptExportWorkflowOptions = {},
): Promise<CptExportWorkflowResult> {
  const dbPath = resolve(options.dbPath ?? DEFAULT_CPT_DB);
  ensureDbExists(dbPath);
  throwIfAborted(options.signal);

  const views: CptRewriteView[] =
    options.views && options.views.length > 0 ? [...options.views] : [...ALL_CPT_VIEWS];
  for (const v of views) {
    if (!ALL_CPT_VIEWS.includes(v)) {
      throw new Error(`未知导出视角：${String(v)}（可选：${ALL_CPT_VIEWS.join(", ")}）`);
    }
  }

  const heldoutRatio = validateHoldoutRatio(options.heldoutRatio ?? DEFAULT_HELDOUT_RATIO);
  const heldoutSalt = nonEmpty(options.heldoutSalt ?? DEFAULT_HELDOUT_SALT, "--heldout-salt");
  const v0MaxChars = options.v0MaxChars ?? DEFAULT_V0_EXPORT_MAX_CHARS;
  if (!Number.isSafeInteger(v0MaxChars) || v0MaxChars < 1_000) {
    throw new Error("--v0-max-chars 必须是 >= 1000 的正整数");
  }
  const includeSyntheses = options.includeSyntheses ?? true;
  const seed = options.seed ?? 42;

  const outPath = nonEmpty(options.outPath ?? "output/cpt/exports/weimingzi-domain.train.jsonl", "--out");
  const heldoutOutRaw =
    options.heldoutOutPath === null || heldoutRatio === 0
      ? undefined
      : options.heldoutOutPath ?? "output/cpt/exports/weimingzi-heldout.jsonl";
  const manifestPath = options.manifestPath ?? `${resolve(outPath)}.manifest.json`;

  const resolvedPaths = resolveAndValidateOutputPlan(
    {
      outPath,
      heldoutOutPath: heldoutOutRaw,
      manifestPath,
    },
    protectedDatabaseFiles(dbPath),
  );

  const store = new CptStore(dbPath);
  try {
    const signal = combineSignals(options.signal, store.signal);
    throwIfAborted(signal);

    const tierCombo = store.resolveTierCombo(options.tierCombo);
    const passedRewrites = store.listPassedRewrites({ tierCombo, views, combo: options.combo });
    const passedSyntheses = includeSyntheses ? store.listPassedSynthesesWithSources(options.combo, tierCombo) : [];

    const trainSamples: CptExportSampleLine[] = [];
    const heldoutSamples: CptExportSampleLine[] = [];
    const trainClusterSet = new Set<string>();
    const heldoutClusterSet = new Set<string>();

    const allClusterIds = new Set<string>();
    for (const row of passedRewrites) allClusterIds.add(row.material.cluster_id);
    for (const syn of passedSyntheses) {
      for (const cid of syn.sourceClusterIds) allClusterIds.add(cid);
    }
    for (const cid of allClusterIds) {
      if (isClusterHeldout(cid, { ratio: heldoutRatio, salt: heldoutSalt })) {
        heldoutClusterSet.add(cid);
      }
    }

    for (const row of passedRewrites) {
      if (row.tier === "drop") continue;
      const clusterId = row.material.cluster_id;
      const isHeldout = heldoutClusterSet.has(clusterId);

      if (isHeldout) {
        if (row.rewrite.view === "v0_source") {
          const segments = splitV0ForExport(cleanExportText(row.rewrite.content, "v0_source"), v0MaxChars);
          segments.forEach((seg, idx) => {
            heldoutSamples.push({
              text: seg,
              source: "weimingzi",
              view: "v0_source",
              tier: row.tier,
              video_id: row.material.video_id,
              cluster_id: clusterId,
              est_tokens: estimateTokens(seg),
              ...(segments.length > 1 ? { segment: `${idx + 1}/${segments.length}` } : {}),
            });
          });
        }
        continue;
      }

      trainClusterSet.add(clusterId);
      if (row.rewrite.view === "v0_source") {
        const segments = splitV0ForExport(cleanExportText(row.rewrite.content, "v0_source"), v0MaxChars);
        segments.forEach((seg, idx) => {
          trainSamples.push({
            text: seg,
            source: "weimingzi",
            view: "v0_source",
            tier: row.tier,
            video_id: row.material.video_id,
            cluster_id: clusterId,
            est_tokens: estimateTokens(seg),
            ...(segments.length > 1 ? { segment: `${idx + 1}/${segments.length}` } : {}),
          });
        });
      } else {
        const cleaned = cleanExportText(row.rewrite.content, row.rewrite.view);
        trainSamples.push({
          text: cleaned,
          source: "weimingzi",
          view: row.rewrite.view,
          tier: row.tier,
          video_id: row.material.video_id,
          cluster_id: clusterId,
          est_tokens: estimateTokens(cleaned),
        });
      }
    }

    let excludedSynthesesByHoldout = 0;
    for (const syn of passedSyntheses) {
      if (syn.sourceClusterIds.some((cid) => heldoutClusterSet.has(cid))) {
        excludedSynthesesByHoldout++;
        continue;
      }
      for (const cid of syn.sourceClusterIds) trainClusterSet.add(cid);
      const cleanedSyn = cleanExportText(syn.synthesis.content, "v3_synthesis");
      trainSamples.push({
        text: cleanedSyn,
        source: "weimingzi",
        view: "v3_synthesis",
        tier: "A",
        video_id: null,
        cluster_id: null,
        est_tokens: estimateTokens(cleanedSyn),
      });
    }

    if (!trainSamples.length && (!resolvedPaths.heldoutOutPath || !heldoutSamples.length)) {
      throw Error("指定 CPT 组合没有可导出的合格记录");
    }
    // Hard anti-leakage verification before touching disk
    assertNoHoldoutLeakage(trainClusterSet, heldoutClusterSet);

    if (options.shuffle) {
      shuffleInPlace(trainSamples, createSeededRng(seed));
    }

    const trainJsonl =
      trainSamples.length > 0 ? trainSamples.map((s) => JSON.stringify(s)).join("\n") + "\n" : "";
    const heldoutJsonl =
      heldoutSamples.length > 0 ? heldoutSamples.map((s) => JSON.stringify(s)).join("\n") + "\n" : "";

    const byView: Record<string, { records: number; chars: number; estTokens: number }> = {};
    let trainChars = 0;
    let trainEstTokens = 0;
    for (const s of trainSamples) {
      trainChars += s.text.length;
      trainEstTokens += s.est_tokens;
      const bucket = byView[s.view] ?? { records: 0, chars: 0, estTokens: 0 };
      bucket.records++;
      bucket.chars += s.text.length;
      bucket.estTokens += s.est_tokens;
      byView[s.view] = bucket;
    }

    const heldoutChars = heldoutSamples.reduce((sum, s) => sum + s.text.length, 0);
    const heldoutEstTokens = heldoutSamples.reduce((sum, s) => sum + s.est_tokens, 0);

    const filterPolicy = {
      tierCombo,
      combo: options.combo,
      views,
      includeSyntheses,
      heldoutRatio,
      heldoutSalt,
      v0MaxChars,
      shuffle: Boolean(options.shuffle),
      seed,
      heldoutClusterCount: heldoutClusterSet.size,
      heldoutClusterSample: [...heldoutClusterSet].sort().slice(0, 20),
    };

    const manifestPayload: Record<string, unknown> = {
      schema: "pi-posttrain-loop.cpt-export.v1",
      framework: "ms-swift",
      datasetFormat: {
        column: "text",
        commandHint: `swift pt --model <BASE_MODEL_27B> --dataset ${resolvedPaths.outPath} --train_type lora --lora_rank 64 --lora_alpha 128 --use_rslora true --target_modules all-linear --packing true --max_length 4096 --torch_dtype bfloat16`,
      },
      dbPath,
      trainOut: resolvedPaths.outPath,
      heldoutOut: resolvedPaths.heldoutOutPath ?? null,
      filterPolicy,
      stats: {
        trainRecords: trainSamples.length,
        trainChars,
        trainEstTokens,
        heldoutRecords: heldoutSamples.length,
        heldoutChars,
        heldoutEstTokens,
        trainClusters: trainClusterSet.size,
        heldoutClusters: heldoutClusterSet.size,
        heldoutOverlap: 0,
        excludedSynthesesByHoldout,
        byView,
      },
    };

    const filesToPublish: Array<{ path: string; content: string }> = [
      { path: resolvedPaths.outPath, content: trainJsonl },
    ];
    if (resolvedPaths.heldoutOutPath !== undefined) {
      filesToPublish.push({ path: resolvedPaths.heldoutOutPath, content: heldoutJsonl });
    }

    await publishOutputFiles({
      files: filesToPublish,
      manifest: { path: resolvedPaths.manifestPath, content: manifestPayload },
      signal,
    });

    const exportRunId = store.recordExportRun({
      exportKind: "domain",
      outputPath: resolvedPaths.outPath,
      manifestPath: resolvedPaths.manifestPath,
      outputSha256: sha256Hex(trainJsonl),
      recordCount: trainSamples.length,
      totalChars: trainChars,
      estTokens: trainEstTokens,
      filterPolicy,
      stats: manifestPayload.stats as Record<string, unknown>,
    });

    let heldoutExportRunId: number | null = null;
    if (resolvedPaths.heldoutOutPath !== undefined) {
      heldoutExportRunId = store.recordExportRun({
        exportKind: "heldout",
        outputPath: resolvedPaths.heldoutOutPath,
        manifestPath: resolvedPaths.manifestPath,
        outputSha256: sha256Hex(heldoutJsonl),
        recordCount: heldoutSamples.length,
        totalChars: heldoutChars,
        estTokens: heldoutEstTokens,
        filterPolicy,
        stats: {
          heldoutClusters: heldoutClusterSet.size,
          heldoutRecords: heldoutSamples.length,
          heldoutChars,
          heldoutEstTokens,
        },
      });
    }

    return {
      db: dbPath,
      trainOut: resolvedPaths.outPath,
      heldoutOut: resolvedPaths.heldoutOutPath ?? null,
      manifestOut: resolvedPaths.manifestPath,
      trainRecords: trainSamples.length,
      trainChars,
      trainEstTokens,
      heldoutRecords: heldoutSamples.length,
      heldoutChars,
      heldoutEstTokens,
      trainClusters: trainClusterSet.size,
      heldoutClusters: heldoutClusterSet.size,
      excludedSynthesesByHoldout,
      byView,
      framework: "ms-swift",
      exportRunId,
      heldoutExportRunId,
    };
  } finally {
    store.close();
  }
}
