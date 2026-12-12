import { normalizeText } from "../shared/utils.js";
import type { CptMaterialRecord, CptRewriteView } from "./store/index.js";

export const DEFAULT_LONG_DOC_THRESHOLD = 12_000;
export const DEFAULT_WINDOW_TARGET_CHARS = 9_000;
export const DEFAULT_WINDOW_MAX_CHARS = 11_500;
export const DEFAULT_V0_EXPORT_MAX_CHARS = 8_000;
const MIN_RULE_NON_WS_CHARS = 400;

const BRACKET_SERIES_RE = /^【([^】]{1,24})】/;

const DROP_TITLE_PATTERNS: ReadonlyArray<{ readonly tag: string; readonly re: RegExp }> = [
  { tag: "title_music", re: /【(?:歌|填词翻唱|翻唱|唱歌|音乐|MV|鬼畜)】/i },
  { tag: "title_song_special", re: /(?:歌声系千里|献唱|翻唱版|原唱)/ },
  { tag: "title_guest_rebroadcast", re: /【(?:转播嘉宾|嘉宾转播|转播)】/ },
  { tag: "title_trivia", re: /【(?:鸡毛蒜皮|抽奖|通知|公告|闲聊花絮|花絮)】/ },
  { tag: "title_sing_short_clip", re: /【唱歌讲哲学】/ },
];

const META_COMMENTARY_RE = /(?:本文主要(?:讲述|探讨|介绍|分析)了|这篇文章(?:讲述|探讨|介绍|分析)了|作者在(?:视频|本篇|文中|讲座)中(?:提到|指出|认为)|主讲人在(?:视频|讲座)中)/g;

const RESIDUAL_TIMESTAMP_RE = /(?:\[\s*\d{1,2}:\d{2}(?::\d{2})?\s*\]|\(\s*\d{1,2}:\d{2}(?::\d{2})?\s*\)|^\s*\d{1,2}:\d{2}:\d{2}\s+)/gm;
const REPEATED_FILLER_RE = /(?:嗯|呃|啊|哦|哈|嘿){4,}/g;

export interface TierRuleEvaluation {
  readonly autoDrop: boolean;
  readonly reason: string | null;
  readonly seriesHint: string | null;
  readonly nonWsChars: number;
  readonly matchedRules: string[];
}

export interface SemanticWindow {
  readonly index: number;
  readonly total: number;
  readonly text: string;
}

export interface RewriteRuleMetrics {
  readonly sourceChars: number;
  readonly outputChars: number;
  readonly compressionRatio: number;
  readonly windowCount: number;
  readonly maxRepeatedSpanCount: number;
  readonly duplicateLineRatio: number;
  readonly metaCommentaryHits: number;
}

export interface RewriteRuleCheckResult {
  readonly passed: boolean;
  readonly issues: string[];
  readonly metrics: RewriteRuleMetrics;
}

export function extractSeriesHint(title: string): string | null {
  const match = BRACKET_SERIES_RE.exec(title.trim());
  if (!match) return null;
  const cleaned = match[1]!.trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function extractHeadings(content: string): string[] {
  const headings: string[] = [];
  for (const line of normalizeText(content).split("\n")) {
    const trimmed = line.trim();
    if (/^#{1,3}\s+\S/.test(trimmed)) {
      headings.push(trimmed.replace(/^#{1,3}\s+/, "").trim());
    }
  }
  return headings;
}

export function stripLeadingTitleLine(content: string): string {
  const normalized = normalizeText(content).replace(/^\uFEFF/, "").replace(/\u200B/g, "");
  const lines = normalized.split("\n");
  if (lines.length > 0 && /^#\s+/.test(lines[0]!.trim())) {
    return lines.slice(1).join("\n").trim();
  }
  return normalized.trim();
}

export function evaluateTierRules(
  material: Pick<CptMaterialRecord, "title" | "content" | "char_count">,
): TierRuleEvaluation {
  const title = material.title.trim();
  const seriesHint = extractSeriesHint(title);
  const body = stripLeadingTitleLine(material.content);
  const nonWsChars = body.replace(/\s+/g, "").length;
  const matchedRules: string[] = [];

  for (const pattern of DROP_TITLE_PATTERNS) {
    if (pattern.re.test(title)) {
      matchedRules.push(pattern.tag);
    }
  }

  if (nonWsChars < MIN_RULE_NON_WS_CHARS) {
    matchedRules.push("too_short");
  }

  if (matchedRules.length > 0) {
    return {
      autoDrop: true,
      reason: `规则预筛淘汰（${matchedRules.join(", ")}，有效正文 ${nonWsChars} 字）`,
      seriesHint,
      nonWsChars,
      matchedRules,
    };
  }

  return {
    autoDrop: false,
    reason: null,
    seriesHint,
    nonWsChars,
    matchedRules,
  };
}

/**
 * Builds a bounded excerpt covering head, middle, and tail for low-cost LLM tiering
 * without losing late-document content in 25K–82K transcripts.
 */
export function buildTierExcerpt(content: string, maxChars = 7_000): string {
  const body = stripLeadingTitleLine(content);
  if (body.length <= maxChars) return body;

  const headLen = Math.floor(maxChars * 0.5);
  const midLen = Math.floor(maxChars * 0.28);
  const tailLen = Math.max(400, maxChars - headLen - midLen);

  const head = body.slice(0, headLen).trim();
  const midStart = Math.max(headLen, Math.floor((body.length - midLen) / 2));
  const mid = body.slice(midStart, midStart + midLen).trim();
  const tail = body.slice(Math.max(midStart + midLen, body.length - tailLen)).trim();

  return `${head}\n\n[... 中段节选 ...]\n\n${mid}\n\n[... 尾段节选 ...]\n\n${tail}`;
}

function buildAnchorHeader(title: string, series?: string | null, uploadDate?: string | null): string {
  const lines = [`# ${title.trim()}`];
  const metaParts: string[] = [];
  if (series && series.trim()) metaParts.push(`系列：${series.trim()}`);
  if (uploadDate && uploadDate.trim()) metaParts.push(`日期：${uploadDate.trim()}`);
  if (metaParts.length > 0) {
    lines.push(metaParts.join(" | "));
  }
  return lines.join("\n");
}

/**
 * Deterministic zero-LLM cleaning for `v0_source`:
 * normalizes whitespace/invisible chars, strips residual timestamps and filler runs,
 * and prepends a clean non-instructional header anchor.
 */
export function cleanSourceForV0(
  material: Pick<CptMaterialRecord, "title" | "content" | "upload_date">,
  series?: string | null,
): string {
  const body = stripLeadingTitleLine(material.content)
    .replace(RESIDUAL_TIMESTAMP_RE, "")
    .replace(REPEATED_FILLER_RE, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const resolvedSeries = series ?? extractSeriesHint(material.title);
  const header = buildAnchorHeader(material.title, resolvedSeries, material.upload_date);
  return `${header}\n\n${body}`;
}

function splitLongBlockBySentences(block: string, maxChars: number): string[] {
  if (block.length <= maxChars) return [block];
  const sentences = block.split(/(?<=[。！？!?；;\n])/).filter((s) => s.length > 0);
  const out: string[] = [];
  let current = "";

  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      if (current.trim()) {
        out.push(current.trim());
        current = "";
      }
      for (let i = 0; i < sentence.length; i += maxChars) {
        const piece = sentence.slice(i, i + maxChars).trim();
        if (piece) out.push(piece);
      }
      continue;
    }
    if (current.length > 0 && current.length + sentence.length > maxChars) {
      out.push(current.trim());
      current = sentence;
    } else {
      current += sentence;
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function packTextBlocks(
  text: string,
  targetChars: number,
  maxChars: number,
  minTailChars: number,
): string[] {
  const rawParagraphs = normalizeText(text)
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const units: string[] = [];
  for (const para of rawParagraphs) {
    if (para.length <= maxChars) {
      units.push(para);
    } else {
      units.push(...splitLongBlockBySentences(para, targetChars));
    }
  }

  if (units.length === 0) return [];

  const chunks: string[] = [];
  let currentParts: string[] = [];
  let currentLen = 0;

  for (const unit of units) {
    const isSubheading = /^##\s+/.test(unit);
    const sep = currentParts.length > 0 ? 2 : 0;
    const wouldExceedTarget = currentParts.length > 0 && currentLen + sep + unit.length > targetChars;
    const wouldExceedMax = currentParts.length > 0 && currentLen + sep + unit.length > maxChars;
    const preferBreakBeforeHeading =
      isSubheading && currentParts.length > 0 && currentLen >= Math.floor(targetChars * 0.55);

    if (wouldExceedMax || wouldExceedTarget || preferBreakBeforeHeading) {
      chunks.push(currentParts.join("\n\n"));
      currentParts = [unit];
      currentLen = unit.length;
    } else {
      currentParts.push(unit);
      currentLen += sep + unit.length;
    }
  }

  if (currentParts.length > 0) {
    chunks.push(currentParts.join("\n\n"));
  }

  // Merge a very short final tail into the previous chunk if within maxChars
  if (chunks.length >= 2) {
    const last = chunks[chunks.length - 1]!;
    const prev = chunks[chunks.length - 2]!;
    if (last.length < minTailChars && prev.length + 2 + last.length <= maxChars) {
      chunks.splice(chunks.length - 2, 2, `${prev}\n\n${last}`);
    }
  }

  return chunks;
}

/**
 * Splits ultra-long documents (> 12K chars by default) into semantic paragraph/heading windows
 * so LLM rewrites do not truncate or degrade on 25K–82K transcripts.
 */
export function splitIntoSemanticWindows(
  content: string,
  options: {
    longThreshold?: number;
    targetWindowChars?: number;
    maxWindowChars?: number;
  } = {},
): SemanticWindow[] {
  const longThreshold = options.longThreshold ?? DEFAULT_LONG_DOC_THRESHOLD;
  const targetWindowChars = options.targetWindowChars ?? DEFAULT_WINDOW_TARGET_CHARS;
  const maxWindowChars =
    options.maxWindowChars ??
    (options.targetWindowChars !== undefined
      ? Math.max(targetWindowChars + 200, Math.round(targetWindowChars * 1.25))
      : DEFAULT_WINDOW_MAX_CHARS);
  const body = stripLeadingTitleLine(content);

  if (body.length <= longThreshold) {
    return [{ index: 1, total: 1, text: body }];
  }

  const minTailChars = Math.min(1_500, Math.floor(targetWindowChars * 0.2));
  const chunks = packTextBlocks(body, targetWindowChars, maxWindowChars, minTailChars);
  return chunks.map((text, idx) => ({
    index: idx + 1,
    total: chunks.length,
    text,
  }));
}

/**
 * Splits a cleaned `v0_source` document for CPT export when it exceeds `maxChars`,
 * repeating a lightweight header anchor with segment index on each exported chunk.
 */
export function splitV0ForExport(text: string, maxChars = DEFAULT_V0_EXPORT_MAX_CHARS): string[] {
  const normalized = normalizeText(text).trim();
  if (normalized.length <= maxChars) return [normalized];

  const lines = normalized.split("\n");
  let headerEnd = 0;
  if (lines[0]?.startsWith("# ")) {
    headerEnd = 1;
    if (lines[1] && /^(?:系列|日期)：/.test(lines[1].trim())) {
      headerEnd = 2;
    }
  }
  const headerLines = lines.slice(0, headerEnd);
  const body = lines.slice(headerEnd).join("\n").trim();
  if (!body) return [normalized];

  const titleLine = headerLines[0] ?? "";
  const metaLine = headerLines[1];
  const headerBudget = titleLine.length + (metaLine ? metaLine.length + 1 : 0) + 20;
  const targetBody = Math.max(1_000, maxChars - headerBudget);
  const maxBody = Math.max(targetBody + 500, maxChars - headerBudget);
  const chunks = packTextBlocks(body, targetBody, maxBody, Math.floor(targetBody * 0.15));

  if (chunks.length <= 1) return [normalized];

  return chunks.map((chunk, idx) => {
    const segTitle = titleLine
      ? `${titleLine}（第 ${idx + 1}/${chunks.length} 段）`
      : `第 ${idx + 1}/${chunks.length} 段`;
    const segHeader = metaLine ? `${segTitle}\n${metaLine}` : segTitle;
    return `${segHeader}\n\n${chunk}`;
  });
}

export function extractContinuationContext(previousOutput: string, maxChars = 220): string {
  const normalized = normalizeText(previousOutput).trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;
  const tail = normalized.slice(-maxChars);
  const boundary = tail.search(/[。！？\n]/);
  if (boundary >= 0 && boundary < maxChars - 40) {
    return tail.slice(boundary + 1).trim();
  }
  return tail.trim();
}

export function stripOuterCodeFence(raw: string): string {
  const trimmed = normalizeText(raw).trim();
  const match = /^```(?:markdown|md|text|txt)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  return (match ? match[1]! : trimmed).trim();
}

function measureMaxRepeatedSpan(text: string, spanLen = 24): number {
  const compact = text.replace(/\s+/g, "");
  if (compact.length < spanLen * 3) return 1;
  const step = 6;
  const counts = new Map<string, number>();
  let maxCount = 1;
  for (let i = 0; i <= compact.length - spanLen; i += step) {
    const span = compact.slice(i, i + spanLen);
    const next = (counts.get(span) ?? 0) + 1;
    counts.set(span, next);
    if (next > maxCount) maxCount = next;
  }
  return maxCount;
}

function measureDuplicateLineRatio(text: string): number {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length >= 16);
  if (lines.length < 4) return 0;
  const unique = new Set(lines);
  return Number(((lines.length - unique.size) / lines.length).toFixed(4));
}

export function checkRewriteRules(options: {
  view: CptRewriteView;
  sourceChars: number;
  outputText: string;
  windowCount?: number;
}): RewriteRuleCheckResult {
  const text = normalizeText(options.outputText).trim();
  const outputChars = text.length;
  const sourceChars = Math.max(1, options.sourceChars);
  const compressionRatio = Number((outputChars / sourceChars).toFixed(4));
  const windowCount = options.windowCount ?? 1;
  const maxRepeatedSpanCount = measureMaxRepeatedSpan(text);
  const duplicateLineRatio = measureDuplicateLineRatio(text);
  const metaCommentaryHits = [...text.matchAll(META_COMMENTARY_RE)].length;

  // Non-blocking diagnostic signals passed to LLM Judge via `ruleMetrics`;
  // only an empty output blocks progression.
  const issues: string[] = [];
  if (outputChars === 0) {
    issues.push("输出为空");
  }

  return {
    passed: outputChars > 0,
    issues,
    metrics: {
      sourceChars,
      outputChars,
      compressionRatio,
      windowCount,
      maxRepeatedSpanCount,
      duplicateLineRatio,
      metaCommentaryHits,
    },
  };
}

/**
 * Lightweight tokenizer-agnostic token estimator tuned for Qwen Chinese/English prose.
 */
export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of trimmed) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    } else if (!/\s/.test(ch)) {
      other++;
    }
  }
  return Math.max(1, Math.ceil(cjk * 0.72 + other * 0.32));
}
