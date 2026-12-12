/**
 * Shared `weimingzi_archive` release-specific material preparation helpers.
 *
 * Reads cleaned, usable documents from `data/weimingzi-corpus.sqlite` and applies
 * Option A packing for r4+ multi-P compilations (`part_count > 1`):
 * - Drops empty / polisher-placeholder `## Pxx` sections.
 * - Keeps compilations <= `--max-chars` (default 20,000) whole under their original `videoId`.
 * - Greedily packs longer compilations along `## Pxx` boundaries, naming chunks
 *   `<videoId>/P01` or `<videoId>/P01-P04` (recognized by `extractVideoKey`).
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  WeimingziCorpusStore,
  normalizeCorpusText,
  type CorpusDocumentRecord,
  type DocKind,
} from "../../src/ingest/index.js";
import { DEFAULT_WEIMINGZI_CORPUS_DB } from "../../src/shared/paths.js";

export const DEFAULT_MAX_MULTIP_CHARS = 20_000;
export const DEFAULT_SEED_DOC_KINDS: readonly DocKind[] = ["lecture"];

const VALID_DOC_KINDS = new Set<DocKind>(["lecture", "notice", "music", "invalid"]);
const PART_HEADING_RE = /^## (P\d+)(?:\s+(.*))?$/;
const MIN_PART_NON_WS_CHARS = 30;
const POLISHER_PLACEHOLDER_RE =
  /^[（(][^）)\n]{0,80}(?:本片段|无实质内容|无有效内容|已清理|无可保留|无声|空白|仅含语气|无法识别|转录失败)[^）)\n]{0,80}[）)]$/;

export interface PreparedWeimingziMaterial {
  readonly videoId: string;
  readonly videoKey: string;
  readonly clusterId: string;
  readonly sourceGroup: string;
  readonly title: string;
  readonly uploadDate: string | null;
  readonly partCount: number;
  readonly content: string;
  readonly sourcePath: string;
}

export interface SplitMultiPResult {
  readonly materials: PreparedWeimingziMaterial[];
  readonly keptWhole: boolean;
  readonly skippedPlaceholderParts: number;
}

interface ParsedPart {
  readonly tag: string;
  readonly header: string;
  readonly body: string;
  readonly sectionText: string;
}

export type MultiPSplitSourceDoc = Pick<
  CorpusDocumentRecord,
  "videoId" | "title" | "partCount" | "content" | "sourcePath"
> &
  Partial<Pick<CorpusDocumentRecord, "videoKey" | "clusterId" | "sourceGroup" | "uploadDate">>;

/**
 * Splits or packs a `weimingzi_archive` r4+ multi-P document along `## Pxx` headings
 * using greedy packing up to `maxChars` (Option A).
 */
export function splitWeimingziMultiP(
  doc: MultiPSplitSourceDoc,
  maxChars = DEFAULT_MAX_MULTIP_CHARS,
): SplitMultiPResult {
  const normalized = normalizeCorpusText(doc.content);
  const videoKey = doc.videoKey ?? doc.videoId;
  const clusterId = doc.clusterId ?? videoKey;
  const sourceGroup = doc.sourceGroup ?? "bili_23191782";
  const uploadDate = doc.uploadDate ?? null;

  const makeMaterial = (
    videoId: string,
    partCount: number,
    content: string,
    sourcePath: string,
  ): PreparedWeimingziMaterial => ({
    videoId,
    videoKey,
    clusterId,
    sourceGroup,
    title: doc.title,
    uploadDate,
    partCount,
    content,
    sourcePath,
  });

  if (doc.partCount <= 1) {
    return {
      materials: normalized ? [makeMaterial(doc.videoId, 1, normalized, doc.sourcePath)] : [],
      keptWhole: true,
      skippedPlaceholderParts: 0,
    };
  }

  const lines = normalized.split("\n");
  const h1Line = lines.find((line) => line.startsWith("# "))?.trim() || `# ${doc.title}`;
  const headingPositions: Array<{ lineIdx: number; tag: string; header: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    const match = PART_HEADING_RE.exec(lines[i]!);
    if (match) {
      headingPositions.push({ lineIdx: i, tag: match[1]!, header: lines[i]!.trim() });
    }
  }

  // Fallback if upstream markdown doesn't contain `## Pxx` headings
  if (headingPositions.length === 0) {
    return {
      materials: normalized
        ? [makeMaterial(doc.videoId, Math.max(1, doc.partCount), normalized, doc.sourcePath)]
        : [],
      keptWhole: true,
      skippedPlaceholderParts: 0,
    };
  }

  const validParts: ParsedPart[] = [];
  let skippedPlaceholderParts = 0;

  for (let i = 0; i < headingPositions.length; i++) {
    const cur = headingPositions[i]!;
    const endIdx = i + 1 < headingPositions.length ? headingPositions[i + 1]!.lineIdx : lines.length;
    const body = lines.slice(cur.lineIdx + 1, endIdx).join("\n").trim();
    const nonWs = body.replace(/\s+/g, "").length;
    if (nonWs < MIN_PART_NON_WS_CHARS || (body.length <= 120 && POLISHER_PLACEHOLDER_RE.test(body))) {
      skippedPlaceholderParts++;
      continue;
    }
    validParts.push({
      tag: cur.tag,
      header: cur.header,
      body,
      sectionText: `${cur.header}\n\n${body}`,
    });
  }

  if (validParts.length === 0) {
    return { materials: [], keptWhole: true, skippedPlaceholderParts };
  }

  const wholeContent = normalizeCorpusText(
    `${h1Line}\n\n${validParts.map((p) => p.sectionText).join("\n\n")}`,
  );
  if (validParts.length === 1 || wholeContent.length <= maxChars) {
    return {
      materials: [makeMaterial(doc.videoId, validParts.length, wholeContent, doc.sourcePath)],
      keptWhole: true,
      skippedPlaceholderParts,
    };
  }

  const chunks: ParsedPart[][] = [];
  let current: ParsedPart[] = [];
  let currentLen = h1Line.length;

  for (const part of validParts) {
    const addedLen = 2 + part.sectionText.length;
    if (current.length > 0 && currentLen + addedLen > maxChars) {
      chunks.push(current);
      current = [part];
      currentLen = h1Line.length + addedLen;
    } else {
      current.push(part);
      currentLen += addedLen;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }

  const materials: PreparedWeimingziMaterial[] = chunks.map((chunk) => {
    const firstTag = chunk[0]!.tag;
    const lastTag = chunk[chunk.length - 1]!.tag;
    const rangeLabel = firstTag === lastTag ? firstTag : `${firstTag}-${lastTag}`;
    const content = normalizeCorpusText(
      `${h1Line}\n\n${chunk.map((p) => p.sectionText).join("\n\n")}`,
    );
    return makeMaterial(
      `${doc.videoId}/${rangeLabel}`,
      chunk.length,
      content,
      `${doc.sourcePath}#${rangeLabel}`,
    );
  });

  return {
    materials,
    keptWhole: false,
    skippedPlaceholderParts,
  };
}

export interface PrepareWeimingziMaterialsOptions {
  readonly corpusDbPath?: string;
  readonly docKinds?: readonly DocKind[];
  readonly maxChars?: number;
}

export interface PreparedWeimingziCorpusBatch {
  readonly corpusDb: string;
  readonly docKinds: DocKind[];
  readonly maxChars: number;
  readonly sourceDocs: number;
  readonly singlePDocs: number;
  readonly multiPDocs: number;
  readonly multiPKeptWhole: number;
  readonly multiPSplitDocs: number;
  readonly skippedPlaceholderParts: number;
  readonly totalMaterials: number;
  readonly maxMaterialChars: number;
  readonly materials: PreparedWeimingziMaterial[];
}

export function prepareWeimingziMaterials(
  options: PrepareWeimingziMaterialsOptions = {},
): PreparedWeimingziCorpusBatch {
  const corpusDb = resolve(options.corpusDbPath ?? DEFAULT_WEIMINGZI_CORPUS_DB);
  const docKinds: DocKind[] =
    options.docKinds && options.docKinds.length > 0
      ? [...options.docKinds]
      : [...DEFAULT_SEED_DOC_KINDS];
  const maxChars = options.maxChars ?? DEFAULT_MAX_MULTIP_CHARS;

  if (!Number.isSafeInteger(maxChars) || maxChars < 1000) {
    throw new Error("--max-chars 必须是 >= 1000 的正整数");
  }
  for (const kind of docKinds) {
    if (!VALID_DOC_KINDS.has(kind)) {
      throw new Error(`未知 doc_kind：${String(kind)}（可选：lecture, notice, music, invalid）`);
    }
  }
  if (!existsSync(corpusDb)) {
    throw new Error(`语料底库不存在：${corpusDb}（请先运行 npm run ingest -- weimingzi run）`);
  }

  let docs: CorpusDocumentRecord[];
  const corpusStore = new WeimingziCorpusStore(corpusDb, { readOnly: true });
  try {
    const status = corpusStore.getStatus();
    if (!status.cleaning || status.cleaning.uncleanedDocs > 0) {
      throw new Error(
        `语料底库尚未完成清洗标注（待清洗 ${status.cleaning?.uncleanedDocs ?? status.totalDocuments} 篇），请先运行 npm run ingest -- weimingzi clean`,
      );
    }
    docs = corpusStore.listDocuments({ usableOnly: true, docKinds });
  } finally {
    corpusStore.close();
  }

  let singlePDocs = 0;
  let multiPDocs = 0;
  let multiPKeptWhole = 0;
  let multiPSplitDocs = 0;
  let skippedPlaceholderParts = 0;
  let maxMaterialChars = 0;
  const materials: PreparedWeimingziMaterial[] = [];

  for (const doc of docs) {
    if (doc.partCount > 1) {
      multiPDocs++;
      const split = splitWeimingziMultiP(doc, maxChars);
      skippedPlaceholderParts += split.skippedPlaceholderParts;
      if (split.keptWhole) multiPKeptWhole++;
      else multiPSplitDocs++;
      for (const m of split.materials) {
        if (m.content.length > maxMaterialChars) maxMaterialChars = m.content.length;
        materials.push(m);
      }
    } else {
      singlePDocs++;
      const content = normalizeCorpusText(doc.content);
      if (!content) continue;
      if (content.length > maxMaterialChars) maxMaterialChars = content.length;
      materials.push({
        videoId: doc.videoId,
        videoKey: doc.videoKey,
        clusterId: doc.clusterId,
        sourceGroup: doc.sourceGroup,
        title: doc.title,
        uploadDate: doc.uploadDate,
        partCount: 1,
        content,
        sourcePath: doc.sourcePath,
      });
    }
  }

  return {
    corpusDb,
    docKinds,
    maxChars,
    sourceDocs: docs.length,
    singlePDocs,
    multiPDocs,
    multiPKeptWhole,
    multiPSplitDocs,
    skippedPlaceholderParts,
    totalMaterials: materials.length,
    maxMaterialChars,
    materials,
  };
}
