import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { callRole, type PiClient } from "../engine/index.js";
import { throwIfAborted } from "../shared/cancellation.js";
import { DEFAULT_TEXTBOOK_PROMPTS_DIR } from "../shared/paths.js";
import { bindRolePrompt, defineRole, type AssembledRole } from "../shared/prompt-loader.js";
import { PublicError } from "../shared/public-error.js";
import { asObject, nonEmpty, parseJson } from "../shared/schema.js";
import type { TextbookScope } from "./roles.js";
import { hasUnsafeTextbookContent, isTextbookPublicText, type TextbookBook, type TextbookChapter } from "./safety.js";
import type { TextbookProfile } from "./store.js";

const QUESTION_KINDS = ["diagnosis", "estimate", "selection", "tradeoff"] as const;
export type TextbookQuestionKind = typeof QUESTION_KINDS[number];

const PROFILES = {
  short: { min: 30, max: 85 },
  medium: { min: 85, max: 175 },
  long: { min: 175, max: 320 },
} satisfies Record<TextbookProfile, { min: number; max: number }>;

export function parseTextbookProfile(raw = "medium"): TextbookProfile {
  const profile = raw.trim().toLowerCase();
  if (profile === "short" || profile === "medium" || profile === "long") return profile;
  throw new Error("--profile 可选 short、medium、long");
}

export function drawTextbookQuestionScope(random: () => number): TextbookScope {
  return random() < 0.5 ? "cross" : "single";
}

interface QuestionInput {
  profile: TextbookProfile;
  kind: TextbookQuestionKind;
  length: { min: number; max: number; target: number };
  scope: TextbookScope;
  bookTitle: string;
  chapters: TextbookChapter[];
  skill: string;
}

export interface GeneratedTextbookQuestion {
  question: string;
  quantitative: boolean;
  kind: TextbookQuestionKind;
  anchors: Array<{ chapterIndex: number; quote: string }>;
}

type TextbookQuestionRole = AssembledRole<QuestionInput, GeneratedTextbookQuestion | undefined>;

const questionRole = defineRole<QuestionInput, GeneratedTextbookQuestion | undefined>({
  id: "textbook.question",
  prompt: {
    kind: "file",
    path: join(DEFAULT_TEXTBOOK_PROMPTS_DIR, "question.md"),
    label: "TEXTBOOK question 系统提示词",
  },
  toPayload: ({ profile, kind, length, scope, bookTitle, chapters, skill }) => ({
    role: "question",
    profile,
    kind,
    length,
    scope,
    bookTitle,
    chapters: chapters.map(({ index, title, summary }) => ({ index, title, summary })),
    skill,
  }),
  parse: (raw, input) => {
    const output = asObject(parseJson(raw), "TEXTBOOK question");
    if (output.action === "skip") return;
    if (output.action !== "question" || typeof output.quantitative !== "boolean") {
      throw new Error("Invalid TEXTBOOK question action or quantitative value");
    }
    const question = nonEmpty(output.question, "TEXTBOOK question text");
    if (!isTextbookPublicText(question) || hasUnsafeTextbookContent(question)) {
      throw new Error("Invalid TEXTBOOK public question");
    }
    if (!Array.isArray(output.anchors) || output.anchors.length !== input.chapters.length) {
      throw new Error("TEXTBOOK question requires one anchor per selected chapter");
    }
    const remaining = new Map(input.chapters.map((chapter) => [chapter.index, chapter.summary]));
    const anchors = output.anchors.map((value: unknown) => {
      const anchor = asObject(value, "TEXTBOOK question anchor");
      const { chapterIndex } = anchor;
      const quote = nonEmpty(anchor.quote, "TEXTBOOK question anchor quote");
      if (typeof chapterIndex !== "number" || !remaining.get(chapterIndex)?.includes(quote)) {
        throw new Error("TEXTBOOK question anchor must quote a selected chapter summary");
      }
      remaining.delete(chapterIndex);
      return { chapterIndex, quote };
    });
    return { question, quantitative: output.quantitative, kind: input.kind, anchors };
  },
});

export async function loadTextbookQuestionRole(promptsDir = DEFAULT_TEXTBOOK_PROMPTS_DIR): Promise<TextbookQuestionRole> {
  return bindRolePrompt(questionRole, await readFile(join(promptsDir, "question.md"), "utf8"));
}

export async function generateTextbookQuestion(options: {
  role: TextbookQuestionRole;
  skill: string;
  client: PiClient;
  profile: TextbookProfile;
  book: TextbookBook;
  chapterIndexes: readonly number[];
  random: () => number;
  signal?: AbortSignal;
}): Promise<GeneratedTextbookQuestion | undefined> {
  const { role, skill, client, profile, book, chapterIndexes, random, signal } = options;
  if (chapterIndexes.length === 0 || new Set(chapterIndexes).size !== chapterIndexes.length) {
    throw new Error("TEXTBOOK question requires a nonempty list of unique chapter indexes");
  }
  const { min, max } = PROFILES[profile];
  const input: QuestionInput = {
    profile,
    scope: chapterIndexes.length === 1 ? "single" : "cross",
    length: { min, max, target: min + Math.floor(random() * (max - min + 1)) },
    kind: QUESTION_KINDS[Math.floor(random() * QUESTION_KINDS.length)]!,
    bookTitle: book.title,
    skill,
    chapters: chapterIndexes.map((index) => {
      const chapter = book.chapters.find((item) => item.index === index);
      if (!chapter) throw new Error(`Chapter ${index} not found in TEXTBOOK book ${book.bookId}`);
      return chapter;
    }),
  };
  throwIfAborted(signal);
  const response = await callRole(client, role, input, { signal, enforceContextBudget: true });
  throwIfAborted(signal);
  try {
    return role.parse(response.text, input);
  } catch {
    throw new PublicError("model_output_invalid");
  }
}
