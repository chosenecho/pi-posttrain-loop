import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sha256Hex } from "../shared/utils.js";
import type { DatasetSplit } from "../shared/types.js";
import { exportArtifactType, validateTrainingExportSources, type TrainingExportRun } from "./training-export-policy.js";

export function checkTrainingExport(input: {
  dbPath: string; evalDbPath: string; explicitEvalDb: boolean; split?: DatasetSplit;
  runs: readonly TrainingExportRun[];
  records: readonly { runId: number; materialId: number; sample?: unknown }[];
  materials: ReadonlyMap<number, { videoKey: string; split: DatasetSplit; splitAssigned?: boolean }>;
}): Record<string, unknown> {
  const artifactType = exportArtifactType(input.split);
  if (artifactType !== "sft_training_dataset") return { artifactType, evalGuard: "not_applicable" };
  const guard = readEvalGuard(input.evalDbPath, input.explicitEvalDb);
  const sources = input.records.map((record) => {
    const material = input.materials.get(record.materialId);
    if (!material) throw new Error(`来源 material_id=${record.materialId} 缺失`);
    return { runId: record.runId, materialId: record.materialId, videoKey: material.videoKey, split: material.split, splitAssigned: material.splitAssigned };
  });
  const evidence = validateTrainingExportSources({ runs: input.runs, sources, evalVideoKeys: guard.videoKeys });
  return { artifactType, evalGuard: guard.evalGuard, eligibility: { ...evidence, selectedContentSha256: sha256Hex(JSON.stringify(input.records.map((record) => ({ runId: record.runId, materialId: record.materialId, sample: record.sample })))), checkedAt: new Date().toISOString(), mainDatabase: databaseIdentity(input.dbPath), evalDatabase: guard.identity, consistency: "independent_read_snapshots" } };
}

/**
 * Training-side leak guard. Deliberately does NOT import `src/eval/*`:
 * it opens the independent eval DB read-only and only reads video keys.
 */
export function databaseIdentity(path: string): Record<string, unknown> {
  if (path === ":memory:") return { path };
  const stats = statSync(path);
  return { path: resolve(path), realPath: realpathSync(path), device: String(stats.dev), inode: String(stats.ino) };
}

export function readEvalGuard(evalDbPath: string, explicitlyConfigured = false): { evalGuard: "checked" | "not_configured"; identity: Record<string, unknown>; videoKeys: Set<string> } {
  let missing = false;
  try { statSync(evalDbPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    missing = true;
  }
  if (missing) {
    if (explicitlyConfigured) throw new Error(`显式指定的评测库不存在：${evalDbPath}`);
    return { evalGuard: "not_configured", identity: { path: resolve(evalDbPath) }, videoKeys: new Set() };
  }
  return { evalGuard: "checked", identity: databaseIdentity(evalDbPath), videoKeys: readEvalVideoKeys(evalDbPath) };
}

export function readEvalVideoKeys(evalDbPath: string): Set<string> {
  const keys = new Set<string>();
  statSync(evalDbPath);
  const db = new DatabaseSync(evalDbPath, { readOnly: true });
  try {
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name),
    );
    if (!tables.has("source_materials") || !tables.has("suite_items")) throw new Error(`评测库 schema 不受支持：${evalDbPath}`);
    const version = tables.has("eval_meta") ? Number(db.prepare("SELECT value FROM eval_meta WHERE key='schema_version'").get()?.value) : NaN;
    if (![3, 4, 5].includes(version)) throw new Error(`评测库 schema 版本不受支持：${version}`);
    for (const table of ["source_materials", "suite_items"]) {
      if (!tables.has(table)) continue;
      for (const row of db.prepare(`SELECT DISTINCT video_key FROM ${table}`).all() as Array<{ video_key: string }>) {
        keys.add(row.video_key);
      }
    }
  } finally {
    db.close();
  }
  return keys;
}

/** Throws when any exported training video also appears in the eval DB. */
export function assertNoEvalLeak(exportedVideoKeys: Iterable<string>, evalVideoKeys: Set<string>, label = "训练导出"): void {
  if (evalVideoKeys.size === 0) return;
  const leaked = [...new Set(exportedVideoKeys)].filter((key) => evalVideoKeys.has(key)).sort();
  if (leaked.length > 0) {
    throw new Error(
      `${label}包含评测库（eval.sqlite）中的视频，存在测试集泄漏风险：${leaked.slice(0, 10).join(", ")}${leaked.length > 10 ? ` 等 ${leaked.length} 个` : ""}`,
    );
  }
}
