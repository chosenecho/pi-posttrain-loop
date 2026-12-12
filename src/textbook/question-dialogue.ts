import type { AgentTool } from "@earendil-works/pi-agent-core";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PiClient } from "../engine/index.js";
import { throwIfAborted } from "../shared/cancellation.js";
import { DEFAULT_TEXTBOOK_PROMPTS_DIR } from "../shared/paths.js";
import { toPublicError } from "../shared/public-error.js";
import { asObject, nonEmpty, parseJson } from "../shared/schema.js";
import { normalizeText } from "../shared/utils.js";
import { loadTextbookDialogueSkills } from "./assets.js";
import { renderAnswer, type TextbookDialogueResult } from "./dialogue.js";
import { executeLedger, LedgerValidationError, type LedgerEntry } from "./ledger.js";
import { parseTextbookJudgeReview, type TextbookReview } from "./roles.js";
import { hasUnsafeTextbookContent, isTextbookPublicText, type TextbookBook } from "./safety.js";

const MAX_READ_CHARS = 2_000;
const MAX_TOTAL_READ_CHARS = 12_000;
const MAX_READ_CALLS = 8;
const MAX_TOOL_ROUNDS = 12;
const DEFAULT_MAX_REVISIONS = 4;

type Stage = "plan" | "solve" | "judge";
type ValidationIssue = TextbookDialogueResult["audit"]["attempts"][number]["validationIssues"][number];
interface OcrChapter {
  index: number;
  startLine: number;
  fullText: string;
}

interface OcrRead {
  attempt: number;
  stage: Stage;
  chapterIndex: number;
  start: number;
  end: number;
  startLine: number;
  endLine: number;
}

export interface TextbookQuestionDialogueOptions {
  book: TextbookBook;
  chapterIndexes: readonly number[];
  question: string;
  quantitative: boolean;
  client: PiClient;
  promptsDir?: string;
  signal?: AbortSignal;
}

export interface TextbookQuestionDialogueResult extends TextbookDialogueResult {
  audit: TextbookDialogueResult["audit"] & { ocrReads: OcrRead[] };
}

/** Maps a UTF-16 character position in the ingested OCR to its original line. */
function sourceLine(chapter: OcrChapter, offset: number): number {
  let line = chapter.startLine;
  for (let newline = chapter.fullText.indexOf("\n"); newline !== -1 && newline < offset;
    newline = chapter.fullText.indexOf("\n", newline + 1)) {
    line++;
  }
  return line;
}

function createOcrReader(
  chapters: ReadonlyMap<number, OcrChapter>,
  stage: Stage,
  attempt: number,
  reads: OcrRead[],
): AgentTool {
  let calls = 0;
  let readChars = 0;
  return {
    name: "read_chapter_ocr",
    label: "读取章节 OCR",
    description: `定位或读取选定章节。传 query 查找原文字词，返回匹配偏移和行号。传 start 和 end 读取 UTF-16 半开区间 [start, end)，每次最多 ${MAX_READ_CHARS} 字符。每阶段最多 ${MAX_READ_CALLS} 次工具调用（搜索和读取合计）、共读取 ${MAX_TOTAL_READ_CHARS} 字符。达到配额后根据已有资料完成输出。`,
    parameters: {
      type: "object",
      properties: {
        chapterIndex: { type: "integer" },
        start: { type: "integer", minimum: 0 },
        end: { type: "integer", minimum: 1 },
        query: { type: "string", minLength: 2, maxLength: 80 },
      },
      required: ["chapterIndex"],
      additionalProperties: false,
    },
    async execute(_id, input, signal) {
      throwIfAborted(signal);
      if (++calls > MAX_READ_CALLS) throw new Error("本阶段的 OCR 读取次数已达上限");
      const { chapterIndex, start, end, query } = asObject(input, "OCR 参数");
      const chapter = typeof chapterIndex === "number" ? chapters.get(chapterIndex) : undefined;
      if (!chapter) throw new Error("只能读取选定章节的 OCR");
      if (query !== undefined) {
        if (typeof query !== "string" || query.trim().length < 2 || query.length > 80 || start !== undefined || end !== undefined) {
          throw new Error("请单独提供 2 至 80 字的原文查询词");
        }
        const pattern = new RegExp(query.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
        const matches = [];
        for (const match of chapter.fullText.matchAll(pattern)) {
          matches.push({ offset: match.index, line: sourceLine(chapter, match.index) });
          if (matches.length === 5) break;
        }
        return { content: [{ type: "text", text: JSON.stringify(matches) }], details: { chapterIndex, matches } };
      }
      if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) || start < 0 || end <= start || end > chapter.fullText.length ||
        end - start > MAX_READ_CHARS) {
        throw new Error("OCR 偏移无效或单次读取范围超限");
      }
      if (readChars + end - start > MAX_TOTAL_READ_CHARS) throw new Error("本阶段的 OCR 读取长度已达上限");
      const text = chapter.fullText.slice(start, end);
      if (!text.trim() || hasUnsafeTextbookContent(text)) throw new Error("所选范围没有可用的教材内容");
      readChars += end - start;
      const read: OcrRead = {
        attempt,
        stage,
        chapterIndex: chapter.index,
        start,
        end,
        startLine: sourceLine(chapter, start),
        endLine: sourceLine(chapter, end - 1),
      };
      reads.push(read);
      return { content: [{ type: "text", text }], details: read };
    },
  };
}

function parseModelOutput<T>(text: string, parse: (raw: string) => T): T {
  try {
    return parse(text);
  } catch (error) {
    throw toPublicError(error, "model_output_invalid");
  }
}

export async function runTextbookQuestionDialogue(
  options: TextbookQuestionDialogueOptions,
): Promise<TextbookQuestionDialogueResult> {
  const { book, chapterIndexes, client, signal } = options;
  throwIfAborted(signal);
  const question = nonEmpty(options.question, "TEXTBOOK question");
  const targets = new Set(chapterIndexes);
  if (!targets.size || targets.size !== chapterIndexes.length) {
    throw new Error("TEXTBOOK question requires distinct selected chapters");
  }
  const audit: TextbookQuestionDialogueResult["audit"] = {
    bookId: book.bookId,
    scope: targets.size === 1 ? "single" : "cross",
    chapterIndexes: [...chapterIndexes],
    grounding: [],
    attempts: [],
    stop: "drop",
    ocrReads: [],
  };
  const drop = (reason: string): TextbookQuestionDialogueResult => ({ status: "drop", messages: [], audit, reason });
  if (hasUnsafeTextbookContent(question) || !isTextbookPublicText(question)) return drop("Question outside supported educational content");
  const chapters = chapterIndexes.map((index) => {
    const chapter = book.chapters.find((item) => item.index === index);
    if (!chapter) throw new Error(`Chapter ${index} not found in TEXTBOOK book ${book.bookId}`);
    return chapter;
  });
  const ocr = new Map<number, OcrChapter>();
  for (const { index, startLine, fullText } of chapters) {
    if (!fullText?.trim()) return drop(`OCR unavailable for selected chapter ${index}`);
    ocr.set(index, { index, startLine, fullText });
  }
  const context = {
    bookTitle: book.title,
    scope: audit.scope,
    chapters: chapters.map(({ index, title, startLine, endLine }) => ({
      index, title, startLine, endLine, ocrLength: ocr.get(index)!.fullText.length,
    })),
    question,
  };
  const dir = options.promptsDir ?? DEFAULT_TEXTBOOK_PROMPTS_DIR;
  const skills = await loadTextbookDialogueSkills();
  const prompts = new Map<Stage, string>();
  async function invoke(stage: Stage, attempt: number, input: Record<string, unknown>): Promise<string> {
    throwIfAborted(signal);
    let systemPrompt = prompts.get(stage);
    if (systemPrompt === undefined) {
      const raw = await readFile(join(dir, `question-${stage}.md`), { encoding: "utf8", signal });
      systemPrompt = nonEmpty(normalizeText(raw), `TEXTBOOK question ${stage} system prompt`);
      prompts.set(stage, systemPrompt);
    }
    throwIfAborted(signal);
    const result = await client.execute({
      roleId: `textbook.question.${stage}`,
      systemPrompt,
      input: { ...context, ...input, ...(stage === "plan" ? {} : { skill: skills[stage] }) },
      tools: [createOcrReader(ocr, stage, attempt, audit.ocrReads)],
      maxToolRounds: MAX_TOOL_ROUNDS,
      enforceContextBudget: true,
      signal,
    });
    throwIfAborted(signal);
    return result.text;
  }

  function missingReads(stage: "solve" | "judge", attempt: number): ValidationIssue[] {
    const read = new Set(audit.ocrReads.filter((item) => item.stage === stage && item.attempt === attempt)
      .map((item) => item.chapterIndex));
    const missing = chapterIndexes.filter((index) => !read.has(index));
    return missing.length ? [{ code: "missing_ocr_reads", location: stage, actual: missing }] : [];
  }

  let quantitative = options.quantitative;
  let recalculate = quantitative;
  let ledger: LedgerEntry[] = [];
  let previousPlan: Record<string, unknown> | undefined;
  let revision: Record<string, unknown> | undefined;
  let lastFeedback = "";
  for (let attempt = 1; attempt <= 1 + DEFAULT_MAX_REVISIONS; attempt++) {
    let answer = "";
    let template = "";
    let review: TextbookReview | null = null;
    let validationIssues: ValidationIssue[] = [];
    let decision: "pass" | "revise" | "drop" = "revise";
    let feedback = "";
    if (recalculate) {
      const raw = await invoke("plan", attempt, { revision, previousPlan, verifiedLedger: ledger });
      if (hasUnsafeTextbookContent(raw)) return drop("Calculation plan outside supported educational content");
      previousPlan = parseModelOutput(raw, (text) => asObject(parseJson(text), "TEXTBOOK question plan"));
      try {
        ledger = executeLedger(previousPlan, ledger);
        if (!ledger.length) validationIssues.push({ code: "missing_calculations" });
      } catch (error) {
        if (!(error instanceof LedgerValidationError)) throw error;
        validationIssues = error.issues;
      }
    }
    if (!validationIssues.length) {
      recalculate = false;
      const raw = await invoke("solve", attempt, { quantitative, verifiedLedger: ledger, revision });
      template = parseModelOutput(raw, (text) => nonEmpty(asObject(parseJson(text), "TEXTBOOK question solve").answer, "TEXTBOOK answer"));
      const rendered = renderAnswer(template, ledger, question);
      answer = rendered.answer;
      if (hasUnsafeTextbookContent(answer)) return drop("Answer outside supported educational content");
      validationIssues = [...rendered.issues, ...missingReads("solve", attempt)];
      if (!isTextbookPublicText(answer)) validationIssues.push({ code: "private_details" });
      if (quantitative && validationIssues.some((issue) => issue.code === "unverified_literal")) {
        recalculate = true;
      }
    }
    if (!validationIssues.length) {
      const raw = await invoke("judge", attempt, { answer, verifiedLedger: ledger });
      if (hasUnsafeTextbookContent(raw)) return drop("Review outside supported educational content");
      review = parseModelOutput(raw, parseTextbookJudgeReview);
      decision = review.decision;
      feedback = review.feedback || review.issues.join("；");
      if (decision !== "drop" && review.quantitative && !ledger.length) {
        quantitative = recalculate = true;
        validationIssues.push({ code: "missing_calculations" });
      }
      if (decision === "pass") {
        validationIssues.push(...missingReads("judge", attempt));
        const grounded = new Set(review.groundedChapters);
        if (grounded.size !== targets.size || chapterIndexes.some((index) => !grounded.has(index))) {
          validationIssues.push({ code: "incomplete_grounding", expected: [...targets], actual: [...grounded] });
        }
      }
      if (decision === "revise" && quantitative && review.repair === "calculation") recalculate = true;
    }
    if (validationIssues.length) {
      decision = "revise";
      feedback = JSON.stringify(validationIssues);
    }
    audit.attempts.push({ turn: 1, attempt, question, answer, ledger: [...ledger], validationIssues, review, decision, feedback });
    if (decision === "pass") {
      audit.stop = "turn_limit";
      return { status: "pass", messages: [{ role: "user", content: question }, { role: "assistant", content: answer }], audit };
    }
    lastFeedback = feedback;
    if (decision === "drop") break;
    revision = { ...(template ? { previousAnswer: template } : {}), feedback, resultIds: review?.resultIds ?? [] };
  }
  return drop(lastFeedback || "Answer did not pass TEXTBOOK review");
}
