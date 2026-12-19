import { existsSync } from "node:fs";
import { createSeededRng, shuffleInPlace, sha256Hex } from "../shared/utils.js";
import { stripLeadingTitleLine } from "./rules.js";
import type { CptRewriteView, CptTier } from "./store/index.js";

export const ALL_CPT_VIEWS: readonly CptRewriteView[] = ["v0_source", "v1_essay", "v2_notes"];
export const ALL_CPT_TIERS: readonly CptTier[] = ["A", "B", "drop"];

const LENGTH_BUCKET_ORDER = ["<1k", "1k-3k", "3k-8k", "8k-15k", "15k-25k", ">=25k"] as const;
export const MAX_JUDGE_SOURCE_CHARS = 30_000;

function lengthBucketOf(charCount: number): (typeof LENGTH_BUCKET_ORDER)[number] {
  if (charCount < 1_000) return "<1k";
  if (charCount < 3_000) return "1k-3k";
  if (charCount < 8_000) return "3k-8k";
  if (charCount < 15_000) return "8k-15k";
  if (charCount < 25_000) return "15k-25k";
  return ">=25k";
}

/**
 * Deterministically samples up to `limit` items balanced across the 6 length strata
 * while spreading selections across distinct `clusterId`s (guarantees Pilot covers >=25K long docs).
 */
export function selectStratifiedByLength<T>(
  items: readonly T[],
  limit: number,
  seed: number,
  accessor: { charCount: (item: T) => number; clusterId: (item: T) => string },
): T[] {
  if (limit <= 0 || items.length === 0) return [];
  if (items.length <= limit) return [...items];

  const rng = createSeededRng(seed);
  const buckets = new Map<string, T[]>();
  for (const bucket of LENGTH_BUCKET_ORDER) buckets.set(bucket, []);
  for (const item of items) {
    buckets.get(lengthBucketOf(accessor.charCount(item)))!.push(item);
  }
  for (const [key, list] of buckets) {
    buckets.set(key, shuffleInPlace([...list], rng));
  }

  const selected: T[] = [];
  const usedClusters = new Set<string>();
  let progress = true;

  while (selected.length < limit && progress) {
    progress = false;
    for (const key of LENGTH_BUCKET_ORDER) {
      if (selected.length >= limit) break;
      const list = buckets.get(key)!;
      if (list.length === 0) continue;

      let pickIdx = list.findIndex((item) => !usedClusters.has(accessor.clusterId(item)));
      if (pickIdx === -1) pickIdx = 0;

      const [picked] = list.splice(pickIdx, 1);
      selected.push(picked!);
      usedClusters.add(accessor.clusterId(picked!));
      progress = true;
    }
  }
  return selected;
}

export function validateMaxRevisions(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 5) {
    throw new Error("--max-revisions 必须是 0–5 的整数");
  }
  return value;
}

export function ensureDbExists(dbPath: string): void {
  if (!existsSync(dbPath)) {
    throw new Error(
      `CPT 数据库不存在：${dbPath}（请先运行 npx tsx scripts/weimingzi/seed-cpt-db.ts 初始化）`,
    );
  }
}

export function buildJudgeSourceText(content: string): string {
  const body = stripLeadingTitleLine(content);
  if (body.length <= MAX_JUDGE_SOURCE_CHARS) return body;
  const half = Math.floor(MAX_JUDGE_SOURCE_CHARS / 2);
  return `${body.slice(0, half).trim()}\n\n[... 中间超长部分略 ...]\n\n${body.slice(-half).trim()}`;
}

export function cptCombo(
  view: string,
  prompts: object,
  skills: Record<string, { sha256: string } | undefined>,
  notesCombo?: string,
) {
  const hashes = Object.entries(skills).map(([role, skill]) => [role, skill?.sha256]);
  return sha256Hex(JSON.stringify(["cpt-v1", view, prompts, hashes, notesCombo]));
}
