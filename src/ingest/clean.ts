import type { CorpusDocumentRecord, DocKind, ExcludeReason } from "./types.js";

const MIN_BODY_CHARS = 30;
const MIN_CPS_DURATION_SEC = 60;
const MIN_CHARS_PER_SEC = 0.25;

const ZERO_WIDTH_OR_CONTROL_RE = /[\u200B-\u200D\u2060\uFEFF\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const POLISHER_PLACEHOLDER_RE =
  /^[（(][^）)\n]{0,80}(?:本片段|无实质内容|无有效内容|已清理|无可保留|无声|空白|仅含语气|无法识别|转录失败)[^）)\n]{0,80}[）)]$/;
const LEADING_TAG_RE = /^\s*【([^】]+)】/;
const MUSIC_WHITELIST_RE = /(?:哲学|意识形态|主义主义|随便聊聊|经典译读|经典阅读|现实观察)/;
const MUSIC_TAG_RE =
  /^(?:翻唱|原曲翻唱|作词翻唱|填词翻唱|再次翻唱|唱歌酬宾|有谁共鸣|写词唱歌|旧曲新唱|清唱|弹唱|K歌|点歌|献唱)$/i;
const NOTICE_TAG_RE =
  /^(?:公告|重要公告|活动公告|广而告之|警告|一个预告|项目预告|直播预告|勇者招募|招募|招聘|国庆快乐|重大调整|经营状况|线下经营|线下对措|项目追踪|项目跟踪|项目介绍|植青小屋|植青俱乐部|植青|情况说明|赛事说明|活动记录|通告|声明|通知|致歉|道歉|辟谣|抽奖|福利|停更|请假)$/;
const NOTICE_TITLE_RE = /(?:账目公示|俱乐部公告|促销活动|活动预告|项目记录_)/;

export interface CleanClassification {
  readonly docId: number;
  readonly docKind: DocKind;
  readonly usable: boolean;
  readonly excludeReason: ExcludeReason | null;
  readonly bodyChars: number;
}

export interface CleanBatchSummary {
  readonly totalDocs: number;
  readonly usableDocs: number;
  readonly excludedDocs: number;
  readonly byDocKind: Record<DocKind, number>;
  readonly byExcludeReason: Record<ExcludeReason, number>;
}

/**
 * Lossless on-read text normalization: strips BOM/zero-width/control chars,
 * trims trailing line spaces, collapses 3+ blank lines, and ensures one trailing `\n`.
 */
export function normalizeCorpusText(raw: string): string {
  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    .replace(ZERO_WIDTH_OR_CONTROL_RE, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned.length > 0 ? `${cleaned}\n` : "";
}

function extractBody(text: string): string {
  const lines = normalizeCorpusText(text).split("\n");
  let i = 0;
  while (i < lines.length && (lines[i]!.trim() === "" || lines[i]!.trim().startsWith("# "))) {
    i++;
  }
  return lines.slice(i).join("\n").trim();
}

function isMusicTitle(title: string, bodyChars: number): boolean {
  const tag = LEADING_TAG_RE.exec(title)?.[1]?.trim() ?? null;
  if (tag && MUSIC_WHITELIST_RE.test(tag)) return false;
  if (tag && MUSIC_TAG_RE.test(tag)) return true;
  return !tag && /翻唱/.test(title) && !MUSIC_WHITELIST_RE.test(title) && bodyChars < 1200;
}

function isNoticeTitle(title: string): boolean {
  const tag = LEADING_TAG_RE.exec(title)?.[1]?.trim() ?? null;
  return (tag !== null && NOTICE_TAG_RE.test(tag)) || NOTICE_TITLE_RE.test(title);
}

/**
 * Pure deterministic rule-based classifier for `weimingzi-corpus` documents:
 * - `invalid` (placeholder / empty / low speech rate) -> `usable=false`, `excludeReason='empty'`
 * - `music` (pure singing/cover; protects `唱歌讲哲学`/`唱歌学哲学`) -> `usable=false`, `excludeReason='music'`
 * - duplicate/clip (`kept=false`) -> preserves real `docKind`, `usable=false`, `excludeReason='duplicate'`
 * - `notice` / `lecture` -> `usable=true`, `excludeReason=null`
 */
export function classifyCorpusDocument(
  doc: Pick<CorpusDocumentRecord, "id" | "title" | "content" | "durationSec" | "kept">,
): CleanClassification {
  const body = extractBody(doc.content);
  const bodyChars = body.length;
  const bodyNonWs = body.replace(/\s+/g, "").length;
  const isPlaceholder = bodyChars <= 120 && POLISHER_PLACEHOLDER_RE.test(body);

  let docKind: DocKind;
  if (isPlaceholder || bodyNonWs < MIN_BODY_CHARS) {
    docKind = "invalid";
  } else if (isMusicTitle(doc.title, bodyChars)) {
    docKind = "music";
  } else if (
    doc.durationSec !== null &&
    doc.durationSec >= MIN_CPS_DURATION_SEC &&
    bodyChars / doc.durationSec < MIN_CHARS_PER_SEC
  ) {
    docKind = "invalid";
  } else if (isNoticeTitle(doc.title)) {
    docKind = "notice";
  } else {
    docKind = "lecture";
  }

  let usable: boolean;
  let excludeReason: ExcludeReason | null;
  if (docKind === "invalid") {
    usable = false;
    excludeReason = "empty";
  } else if (docKind === "music") {
    usable = false;
    excludeReason = "music";
  } else if (!doc.kept) {
    usable = false;
    excludeReason = "duplicate";
  } else {
    usable = true;
    excludeReason = null;
  }

  return { docId: doc.id, docKind, usable, excludeReason, bodyChars };
}

export function classifyCorpusDocuments(
  docs: readonly Pick<CorpusDocumentRecord, "id" | "title" | "content" | "durationSec" | "kept">[],
): { results: CleanClassification[]; summary: CleanBatchSummary } {
  const results: CleanClassification[] = [];
  const byDocKind: Record<DocKind, number> = { lecture: 0, notice: 0, music: 0, invalid: 0 };
  const byExcludeReason: Record<ExcludeReason, number> = { duplicate: 0, empty: 0, music: 0 };
  let usableDocs = 0;

  for (const doc of docs) {
    const res = classifyCorpusDocument(doc);
    results.push(res);
    byDocKind[res.docKind]++;
    if (res.usable) {
      usableDocs++;
    } else if (res.excludeReason) {
      byExcludeReason[res.excludeReason]++;
    }
  }

  return {
    results,
    summary: {
      totalDocs: docs.length,
      usableDocs,
      excludedDocs: docs.length - usableDocs,
      byDocKind,
      byExcludeReason,
    },
  };
}
