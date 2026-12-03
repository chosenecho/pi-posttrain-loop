import { sha256Hex } from "../shared/utils.js";
import type {
  ClusterEdge,
  ClusterSummary,
  ClusteredDoc,
  ClusteringStats,
  DedupeReason,
  PolishedSourceDoc,
} from "./types.js";

const HEADING_LINE_RE = /^\s*#{1,6}\s+.*$/;
const NON_ALNUM_CJK_RE = /[^0-9a-z\u4e00-\u9fff]+/g;

const KGRAM_SIZE = 8;
const SAMPLE_MASK = 15; // ~1/16 shift-invariant sampling
const MAX_POSTING_DOCS = 35;
const MIN_SHARED_SAMPLES = 5;
const MIN_SAMPLED_CONTAINMENT = 0.14;
const MIN_EXACT_DEDUP_CHARS = 20;
const MIN_NEAR_MATCH_CHARS = 120;

export interface ClusterOptions {
  /** When false, clusters are still built for leak-proof splitting, but no docs are dropped. Default: true. */
  readonly dedup?: boolean;
}

export interface ClusterResult {
  readonly docs: ClusteredDoc[];
  readonly clusters: ClusterSummary[];
  readonly edges: ClusterEdge[];
  readonly stats: ClusteringStats;
}

/** Removes leading Markdown title headings so identical bodies with different titles match. */
export function stripLeadingHeadings(markdown: string): string {
  const lines = markdown.split("\n");
  let idx = 0;
  while (idx < lines.length && (!lines[idx]!.trim() || HEADING_LINE_RE.test(lines[idx]!))) {
    idx++;
  }
  const body = lines.slice(idx).join("\n").trim();
  return body || markdown.trim();
}

/** Normalizes body text to lowercase CJK + ASCII alphanumerics for robust fingerprinting. */
export function normalizeBodyForFingerprint(markdown: string): string {
  return stripLeadingHeadings(markdown).toLowerCase().replace(NON_ALNUM_CJK_RE, "");
}

function powMod32(base: number, exp: number): number {
  let result = 1;
  let b = base >>> 0;
  let e = exp;
  while (e > 0) {
    if ((e & 1) === 1) result = Math.imul(result, b) >>> 0;
    b = Math.imul(b, b) >>> 0;
    e >>>= 1;
  }
  return result;
}

const BASE_1 = 131;
const BASE_2 = 13131;
const POW_1 = powMod32(BASE_1, KGRAM_SIZE - 1);
const POW_2 = powMod32(BASE_2, KGRAM_SIZE - 1);

/**
 * Extracts shift-invariant sampled 20-gram hashes (~1/32 density) in O(n) with
 * zero substring allocations, used for fast candidate pair recall.
 */
function extractSampledKgramHashes(text: string): Set<number> {
  const set = new Set<number>();
  const len = text.length;
  if (len < KGRAM_SIZE) return set;

  let h1 = 0;
  for (let i = 0; i < KGRAM_SIZE; i++) {
    h1 = (Math.imul(h1, BASE_1) + text.charCodeAt(i)) >>> 0;
  }
  if (((h1 ^ (h1 >>> 16)) & SAMPLE_MASK) === 0) {
    set.add(h1);
  }
  for (let i = KGRAM_SIZE; i < len; i++) {
    const outCode = text.charCodeAt(i - KGRAM_SIZE);
    const inCode = text.charCodeAt(i);
    h1 = (Math.imul((h1 - Math.imul(outCode, POW_1)) >>> 0, BASE_1) + inCode) >>> 0;
    if (((h1 ^ (h1 >>> 16)) & SAMPLE_MASK) === 0) {
      set.add(h1);
    }
  }
  return set;
}

/**
 * Extracts exact 53-bit double-rolling-hash 20-gram set in O(n) for precise
 * Jaccard & containment verification on recalled candidate pairs.
 */
function extractExactKgramSet(text: string): Set<number> {
  const set = new Set<number>();
  const len = text.length;
  if (len < KGRAM_SIZE) return set;

  let h1 = 0;
  let h2 = 0;
  for (let i = 0; i < KGRAM_SIZE; i++) {
    const c = text.charCodeAt(i);
    h1 = (Math.imul(h1, BASE_1) + c) >>> 0;
    h2 = (Math.imul(h2, BASE_2) + c) >>> 0;
  }
  // Combine 26 bits of h1 + 27 bits of h2 -> exact 53-bit safe integer key
  set.add((h1 & 0x3ffffff) * 0x8000000 + (h2 & 0x7ffffff));

  for (let i = KGRAM_SIZE; i < len; i++) {
    const outCode = text.charCodeAt(i - KGRAM_SIZE);
    const inCode = text.charCodeAt(i);
    h1 = (Math.imul((h1 - Math.imul(outCode, POW_1)) >>> 0, BASE_1) + inCode) >>> 0;
    h2 = (Math.imul((h2 - Math.imul(outCode, POW_2)) >>> 0, BASE_2) + inCode) >>> 0;
    set.add((h1 & 0x3ffffff) * 0x8000000 + (h2 & 0x7ffffff));
  }
  return set;
}

function countIntersection(a: Set<number>, b: Set<number>): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let count = 0;
  for (const val of small) {
    if (large.has(val)) count++;
  }
  return count;
}

/** Deterministic priority ranking: returns < 0 when `a` is preferred over `b`. */
export function compareDocPriority(a: PolishedSourceDoc, b: PolishedSourceDoc): number {
  const aCompleted = a.status === "completed" ? 0 : 1;
  const bCompleted = b.status === "completed" ? 0 : 1;
  if (aCompleted !== bCompleted) return aCompleted - bCompleted;

  if (a.auditHigh !== b.auditHigh) return a.auditHigh - b.auditHigh;
  if (a.revisionFailed !== b.revisionFailed) return a.revisionFailed - b.revisionFailed;

  const aBodyLen = normalizeBodyForFingerprint(a.content).length;
  const bBodyLen = normalizeBodyForFingerprint(b.content).length;
  if (aBodyLen !== bBodyLen) return bBodyLen - aBodyLen;

  const aBili = a.sourceGroup === "bili_23191782" ? 0 : 1;
  const bBili = b.sourceGroup === "bili_23191782" ? 0 : 1;
  if (aBili !== bBili) return aBili - bBili;

  return a.videoId.localeCompare(b.videoId);
}

class UnionFind {
  private readonly parent: Int32Array;
  constructor(size: number) {
    this.parent = new Int32Array(size);
    for (let i = 0; i < size; i++) this.parent[i] = i;
  }
  find(x: number): number {
    let root = x;
    while (this.parent[root]! !== root) root = this.parent[root]!;
    let cur = x;
    while (cur !== root) {
      const next = this.parent[cur]!;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    if (ra < rb) this.parent[rb] = ra;
    else this.parent[ra] = rb;
  }
}

/**
 * Clusters documents to prevent leakage across multi-P parts, cross-platform duplicates,
 * and livestream-vs-clip containment, and optionally deduplicates redundant copies.
 */
export function clusterAndDedupDocs(
  docs: readonly PolishedSourceDoc[],
  options: ClusterOptions = {},
): ClusterResult {
  const dedupEnabled = options.dedup ?? true;
  const n = docs.length;
  const uf = new UnionFind(n);
  const edges: ClusterEdge[] = [];
  const dropMark = new Map<number, { reason: DedupeReason; winnerIdx: number }>();

  const markDropped = (loserIdx: number, winnerIdx: number, reason: DedupeReason) => {
    if (loserIdx === winnerIdx) return;
    const existing = dropMark.get(loserIdx);
    if (!existing) {
      dropMark.set(loserIdx, { reason, winnerIdx });
      return;
    }
    // Prefer higher-confidence dedupe reason or better winner
    const rank: Record<DedupeReason, number> = {
      exact_duplicate: 0,
      near_duplicate: 1,
      contained_clip: 2,
    };
    if (
      rank[reason] < rank[existing.reason] ||
      (rank[reason] === rank[existing.reason] &&
        compareDocPriority(docs[winnerIdx]!, docs[existing.winnerIdx]!) < 0)
    ) {
      dropMark.set(loserIdx, { reason, winnerIdx });
    }
  };

  // Pass 1: Multi-P same-BV grouping (never drops distinct parts)
  const byVideoKey = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const key = docs[i]!.videoKey;
    const list = byVideoKey.get(key);
    if (list) list.push(i);
    else byVideoKey.set(key, [i]);
  }
  for (const indices of byVideoKey.values()) {
    if (indices.length < 2) continue;
    const anchor = indices[0]!;
    for (let k = 1; k < indices.length; k++) {
      uf.union(anchor, indices[k]!);
      edges.push({ docA: anchor, docB: indices[k]!, kind: "multi_p" });
    }
  }

  // Pass 2: Exact normalized-body duplicate grouping & dedup
  const normalizedBodies: string[] = new Array(n);
  const byExactHash = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const body = normalizeBodyForFingerprint(docs[i]!.content);
    normalizedBodies[i] = body;
    if (body.length >= MIN_EXACT_DEDUP_CHARS) {
      const h = sha256Hex(body);
      const list = byExactHash.get(h);
      if (list) list.push(i);
      else byExactHash.set(h, [i]);
    }
  }

  const exactDropped = new Set<number>();
  for (const indices of byExactHash.values()) {
    if (indices.length < 2) continue;
    const sorted = [...indices].sort((a, b) => compareDocPriority(docs[a]!, docs[b]!));
    const winner = sorted[0]!;
    for (let k = 1; k < sorted.length; k++) {
      const loser = sorted[k]!;
      uf.union(winner, loser);
      edges.push({ docA: winner, docB: loser, kind: "exact_duplicate", jaccard: 1, containment: 1 });
      markDropped(loser, winner, "exact_duplicate");
      exactDropped.add(loser);
    }
  }

  // Pass 3: Near-duplicate & livestream-vs-clip containment via sampled k-gram recall
  const invertedIndex = new Map<number, number[]>();
  const sampleSizes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (exactDropped.has(i)) continue;
    const body = normalizedBodies[i]!;
    if (body.length < MIN_NEAR_MATCH_CHARS) continue;
    const samples = extractSampledKgramHashes(body);
    sampleSizes[i] = samples.size;
    for (const h of samples) {
      let posting = invertedIndex.get(h);
      if (!posting) {
        posting = [i];
        invertedIndex.set(h, posting);
      } else if (posting.length <= MAX_POSTING_DOCS) {
        posting.push(i);
      }
    }
  }

  const pairSampleCounts = new Map<number, number>();
  for (const posting of invertedIndex.values()) {
    if (posting.length < 2 || posting.length > MAX_POSTING_DOCS) continue;
    for (let a = 0; a < posting.length; a++) {
      const idxA = posting[a]!;
      for (let b = a + 1; b < posting.length; b++) {
        const idxB = posting[b]!;
        const key = idxA * n + idxB;
        pairSampleCounts.set(key, (pairSampleCounts.get(key) ?? 0) + 1);
      }
    }
  }

  // Lazy exact k-gram set cache for recalled candidate docs only
  const exactKgramCache = new Map<number, Set<number>>();
  const getExactSet = (idx: number): Set<number> => {
    let cached = exactKgramCache.get(idx);
    if (!cached) {
      cached = extractExactKgramSet(normalizedBodies[idx]!);
      exactKgramCache.set(idx, cached);
    }
    return cached;
  };

  for (const [pairKey, sharedSamples] of pairSampleCounts.entries()) {
    if (sharedSamples < MIN_SHARED_SAMPLES) continue;
    const idxA = Math.floor(pairKey / n);
    const idxB = pairKey - idxA * n;
    const minSampleSize = Math.min(sampleSizes[idxA]!, sampleSizes[idxB]!);
    if (minSampleSize === 0 || sharedSamples / minSampleSize < MIN_SAMPLED_CONTAINMENT) continue;

    const setA = getExactSet(idxA);
    const setB = getExactSet(idxB);
    const minSize = Math.min(setA.size, setB.size);
    if (minSize === 0) continue;

    const shared = countIntersection(setA, setB);
    if (shared < 60) continue;

    const unionSize = setA.size + setB.size - shared;
    const jaccard = shared / unionSize;
    const containment = shared / minSize;
    const lenA = normalizedBodies[idxA]!.length;
    const lenB = normalizedBodies[idxB]!.length;
    const lenRatio = Math.min(lenA, lenB) / Math.max(lenA, lenB);
    const sameVideoKey = docs[idxA]!.videoKey === docs[idxB]!.videoKey;

    if (lenRatio >= 0.65 && (jaccard >= 0.3 || containment >= 0.48)) {
      uf.union(idxA, idxB);
      edges.push({
        docA: idxA,
        docB: idxB,
        kind: "near_duplicate",
        jaccard: Number(jaccard.toFixed(4)),
        containment: Number(containment.toFixed(4)),
        sharedKgrams: shared,
      });
      const [winner, loser] = compareDocPriority(docs[idxA]!, docs[idxB]!) <= 0 ? [idxA, idxB] : [idxB, idxA];
      markDropped(loser, winner, "near_duplicate");
    } else if (
      containment >= (sameVideoKey ? 0.65 : 0.45) &&
      shared >= 100 &&
      lenRatio < 0.85
    ) {
      // Full livestream/video beats a contained short clip even if full video has polish warnings
      uf.union(idxA, idxB);
      edges.push({
        docA: idxA,
        docB: idxB,
        kind: "contained_clip",
        jaccard: Number(jaccard.toFixed(4)),
        containment: Number(containment.toFixed(4)),
        sharedKgrams: shared,
      });
      const [winner, loser] = lenA >= lenB ? [idxA, idxB] : [idxB, idxA];
      markDropped(loser, winner, "contained_clip");
    } else if (containment >= 0.25 && shared >= 250) {
      // Partial overlap: keep both docs, union into same cluster for leak-proof splits
      uf.union(idxA, idxB);
      edges.push({
        docA: idxA,
        docB: idxB,
        kind: "partial_overlap",
        jaccard: Number(jaccard.toFixed(4)),
        containment: Number(containment.toFixed(4)),
        sharedKgrams: shared,
      });
    }
  }

  // Group into connected components & resolve transitive winner chains safely
  const components = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = uf.find(i);
    const list = components.get(root);
    if (list) list.push(i);
    else components.set(root, [i]);
  }

  const resolveFinalWinner = (idx: number): number => {
    let cur = idx;
    const visited = new Set<number>([cur]);
    while (dropMark.has(cur)) {
      const next = dropMark.get(cur)!.winnerIdx;
      if (visited.has(next)) break;
      visited.add(next);
      cur = next;
    }
    return cur;
  };

  // Guard against any pathological cycle where every member of a component got marked dropped
  for (const members of components.values()) {
    const keptAny = members.some((idx) => !dropMark.has(idx));
    if (!keptAny && members.length > 0) {
      const best = [...members].sort((a, b) => compareDocPriority(docs[a]!, docs[b]!))[0]!;
      dropMark.delete(best);
    }
  }

  // Build deterministic cluster summaries & per-doc assignments
  const docAssignments: ClusteredDoc[] = new Array(n);
  const clusters: ClusterSummary[] = [];

  for (const members of components.values()) {
    const sortedMembers = [...members].sort((a, b) => compareDocPriority(docs[a]!, docs[b]!));
    const keptMembers = dedupEnabled
      ? sortedMembers.filter((idx) => !dropMark.has(idx))
      : sortedMembers;
    const primaryIdx = keptMembers[0] ?? sortedMembers[0]!;
    const clusterKey = docs[primaryIdx]!.videoKey;
    const clusterId = `c_${sha256Hex(clusterKey).slice(0, 12)}`;

    for (const idx of members) {
      const mark = dedupEnabled ? dropMark.get(idx) : undefined;
      const finalWinner = mark ? resolveFinalWinner(idx) : null;
      docAssignments[idx] = {
        doc: docs[idx]!,
        clusterId,
        clusterKey,
        clusterSize: members.length,
        kept: !mark,
        dedupeReason: mark ? mark.reason : null,
        duplicateOfVideoId: finalWinner !== null && finalWinner !== idx ? docs[finalWinner]!.videoId : null,
      };
    }

    clusters.push({
      clusterId,
      clusterKey,
      memberCount: members.length,
      keptCount: keptMembers.length,
      dedupedCount: members.length - keptMembers.length,
      videoIds: sortedMembers.map((idx) => docs[idx]!.videoId),
      keptVideoIds: keptMembers.map((idx) => docs[idx]!.videoId),
    });
  }

  clusters.sort((a, b) => a.clusterKey.localeCompare(b.clusterKey));

  const dedupedByReason: Record<DedupeReason, number> = {
    exact_duplicate: 0,
    near_duplicate: 0,
    contained_clip: 0,
  };
  let keptDocs = 0;
  let dedupedDocs = 0;
  for (const item of docAssignments) {
    if (item.kept) {
      keptDocs++;
    } else {
      dedupedDocs++;
      if (item.dedupeReason) dedupedByReason[item.dedupeReason]++;
    }
  }

  const edgesByKind: Record<ClusterEdge["kind"], number> = {
    multi_p: 0,
    exact_duplicate: 0,
    near_duplicate: 0,
    contained_clip: 0,
    partial_overlap: 0,
  };
  for (const edge of edges) {
    edgesByKind[edge.kind]++;
  }

  return {
    docs: docAssignments,
    clusters,
    edges,
    stats: {
      totalDocs: n,
      totalClusters: clusters.length,
      multiDocClusters: clusters.filter((c) => c.memberCount > 1).length,
      keptDocs,
      dedupedDocs,
      dedupedByReason,
      edgesByKind,
      dedupEnabled,
    },
  };
}
