import { sha256Hex } from "../shared/utils.js";

export const DEFAULT_HELDOUT_SALT = "weimingzi-cpt-heldout-v1";
export const DEFAULT_HELDOUT_RATIO = 0.05;

export interface HoldoutOptions {
  readonly ratio?: number;
  readonly salt?: string;
}

export function validateHoldoutRatio(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio < 0 || ratio >= 0.5) {
    throw new Error("--heldout-ratio 必须是 [0, 0.5) 之间的数字");
  }
  return ratio;
}

/**
 * Deterministic cluster-level holdout check using SHA-256 over `<salt>:<cluster_id>`.
 * Uses the first 8 bytes (16 hex chars) modulo 10,000 for uniform, reproducible bucketing.
 */
export function isClusterHeldout(clusterId: string, options: HoldoutOptions = {}): boolean {
  const ratio = validateHoldoutRatio(options.ratio ?? DEFAULT_HELDOUT_RATIO);
  if (ratio === 0) return false;
  const salt = options.salt ?? DEFAULT_HELDOUT_SALT;
  const digest = sha256Hex(`${salt}:${clusterId}`);
  const bucket = Number(BigInt(`0x${digest.slice(0, 16)}`) % 10_000n);
  return bucket < Math.round(ratio * 10_000);
}

export function partitionClustersByHoldout(
  clusterIds: Iterable<string>,
  options: HoldoutOptions = {},
): {
  readonly trainClusters: Set<string>;
  readonly heldoutClusters: Set<string>;
} {
  const trainClusters = new Set<string>();
  const heldoutClusters = new Set<string>();
  for (const clusterId of clusterIds) {
    if (isClusterHeldout(clusterId, options)) {
      heldoutClusters.add(clusterId);
    } else {
      trainClusters.add(clusterId);
    }
  }
  return { trainClusters, heldoutClusters };
}

/**
 * Hard anti-leakage guard verifying zero cluster overlap between exported train and heldout sets.
 */
export function assertNoHoldoutLeakage(
  trainClusterIds: Iterable<string>,
  heldoutClusterIds: Iterable<string>,
): void {
  const heldout = heldoutClusterIds instanceof Set ? heldoutClusterIds : new Set(heldoutClusterIds);
  const leaked: string[] = [];
  for (const cid of trainClusterIds) {
    if (heldout.has(cid)) {
      leaked.push(cid);
    }
  }
  if (leaked.length > 0) {
    const sample = [...new Set(leaked)].slice(0, 5).join(", ");
    throw new Error(`检测到 CPT heldout 簇泄漏到训练集（${leaked.length} 处，示例：${sample}）`);
  }
}
