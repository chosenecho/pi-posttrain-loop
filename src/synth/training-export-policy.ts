import type { DatasetSplit } from "../shared/types.js";
import { sha256Hex } from "../shared/utils.js";

export const TRAINING_EXPORT_POLICY_VERSION = "training-export-v1";
export interface TrainingExportRun {
  id: number;
  kind: string;
  status?: string;
  importKey?: string | null;
  config?: Record<string, unknown>;
  exportPolicy: Record<string, unknown>;
}

/** Legacy runs without a mode remain valid; imported/demo runs never acquire formal training identity. */
export function isFormalTrainingRun(run: TrainingExportRun): boolean {
  return run.kind === "answer_judge" && run.status === "completed"
    && !run.importKey && (run.config?.mode === undefined || ["live", "sqlite-batch", "sqlite-judge", "sqlite-batch-no-skill", "sqlite-judge-no-skill"].includes(String(run.config.mode)))
    && (run.exportPolicy.training_enabled === true || run.exportPolicy.training_enabled === 1)
    && (run.exportPolicy.split ?? "train") === "train";
}

export function assertFormalTrainingRun(run: TrainingExportRun): void {
  if (!isFormalTrainingRun(run)) throw new Error(`run_id=${run.id} 不具备正式训练导出资格（要求 live、completed、training_enabled、train）`);
}

export function exportArtifactType(split?: DatasetSplit): "sft_training_dataset" | "dpo_candidate_pool" | "review_dataset" {
  return split === undefined || split === "train" ? "sft_training_dataset" : split === "dpo" ? "dpo_candidate_pool" : "review_dataset";
}

/** Pure source validation shared by synth and CoT. Cross-database reads are separate snapshots. */
export function validateTrainingExportSources(input: {
  sources: readonly { runId: number; materialId: number; videoKey: string; split: DatasetSplit; splitAssigned?: boolean }[];
  runs: readonly TrainingExportRun[];
  evalVideoKeys: ReadonlySet<string>;
}): { policyVersion: string; sourceIdentitySha256: string; sourceCount: number; videoCount: number; runIds: number[] } {
  for (const run of input.runs) assertFormalTrainingRun(run);
  const runIds = new Set(input.runs.map((run) => run.id));
  const sorted = [...input.sources].sort((a, b) => a.runId - b.runId || a.materialId - b.materialId || a.videoKey.localeCompare(b.videoKey));
  for (const source of sorted) {
    if (!runIds.has(source.runId)) throw new Error(`来源 run_id=${source.runId} 缺少资格证据`);
    if (source.splitAssigned === false) throw new Error(`training_split_unassigned: ${source.videoKey} 缺少持久分区，请先同步视频分区`);
    if (source.split !== "train") throw new Error(`训练来源 ${source.videoKey} 持久分区为 ${source.split}，要求 train`);
    if (input.evalVideoKeys.has(source.videoKey)) throw new Error(`训练导出包含评测库视频，存在测试集泄漏风险：${source.videoKey}`);
  }
  return { policyVersion: TRAINING_EXPORT_POLICY_VERSION, sourceIdentitySha256: sha256Hex(JSON.stringify(sorted)), sourceCount: sorted.length,
    videoCount: new Set(sorted.map((source) => source.videoKey)).size, runIds: [...runIds].sort((a, b) => a - b) };
}
