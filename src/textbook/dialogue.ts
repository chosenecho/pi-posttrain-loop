import { callRole, type PiClient } from "../engine/index.js";
import type { AssembledRole } from "../shared/prompt-loader.js";
import { createAttemptCancellation, rethrowIfAborted, throwIfAborted } from "../shared/cancellation.js";
import { PublicError, publicErrorMessage, toPublicError } from "../shared/public-error.js";
import {
  DEFAULT_CALL_RETRY_DELAY_MS,
  runWithRetry,
  validateCallMaxAttempts,
} from "../shared/retry.js";
import { nonEmpty, validateMaxAttempts, validateMaxTurns } from "../shared/schema.js";
import type { Review } from "../shared/types.js";
import { sha256Hex } from "../shared/utils.js";
import { loadTextbookRoles, type BoundTextbookRoles } from "./assets.js";
import { executeLedger, LedgerValidationError, type LedgerEntry } from "./ledger.js";
import {
  type TextbookEvidence,
  type TextbookGrounding,
  type TextbookMessage,
  type TextbookReview,
  type TextbookRole,
  type TextbookScope,
} from "./roles.js";
import { hasUnsafeTextbookContent, isTextbookPublicText, type TextbookBook } from "./safety.js";

export type { TextbookRole, TextbookScope };

export interface TextbookProgressEvent {
  role: TextbookRole;
  event: "start" | "complete" | "retry" | "failed";
  elapsedMs: number;
  attempt?: number;
  code?: string;
  httpStatus?: number;
  stopReason?: string;
}

/** Completed calls are replayed only for the exact evidence, question and protocol identity. */
export interface TextbookDialogueCheckpoint {
  version: 1;
  identity: string;
  calls: Array<{ key: string; text: string }>;
  invalidOutputs?: Array<{ key: string; role: TextbookRole; text: string; reason: string }>;
  ledgers: Array<{ turn: number; attempt: number; entries: LedgerEntry[] }>;
}

export interface TextbookDialogueOptions {
  book: TextbookBook;
  chapterIndexes: number[];
  scope: TextbookScope;
  client: PiClient;
  promptsDir?: string;
  boundRoles?: BoundTextbookRoles;
  runIdentity?: string;
  usageRef?: readonly number[];
  maxTurns?: number;
  maxAttempts?: number;
  maxTaskMs?: number;
  callMaxAttempts?: number;
  maxStageMs?: number;
  seed?: string;
  signal?: AbortSignal;
  checkpoint?: TextbookDialogueCheckpoint;
  onCheckpoint?: (checkpoint: TextbookDialogueCheckpoint) => void;
  onProgress?: (event: TextbookProgressEvent) => void;
}

interface ValidationIssue { code: string; resultId?: string; location?: string; expected?: unknown; actual?: unknown }
interface Attempt {
  turn: number;
  attempt: number;
  question: string;
  answer: string;
  ledger: LedgerEntry[];
  validationIssues: ValidationIssue[];
  review: TextbookReview | null;
  decision: Review["decision"];
  feedback: string;
}
export interface TextbookDialogueAudit {
  bookId: string;
  scope: TextbookScope;
  chapterIndexes: number[];
  grounding: TextbookGrounding[];
  attempts: Attempt[];
  stop: "followup_stop" | "turn_limit" | "drop";
}
export interface TextbookDialogueResult {
  status: "pass" | "drop";
  messages: TextbookMessage[];
  audit: TextbookDialogueAudit;
  reason?: string;
}

function numericText(text: string): string {
  const decimal = "[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:e[+-]?\\d+)?";
  const superscripts: Record<string, string> = { "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4", "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9", "⁻": "-", "⁺": "+" };
  return text.replace(/−/g, "-")
    .replace(/(?:×|\\times)\s*10([⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺]+)/g, (_all, exponent: string) => `e${[...exponent].map((c) => superscripts[c]).join("")}`)
    .replace(/(?:×|\\times)\s*10\s*\^\s*\{?([+-]?\d+)\}?/g, "e$1")
    .replace(new RegExp(`\\\\frac\\s*\\{\\s*(${decimal})\\s*\\}\\s*\\{\\s*(${decimal})\\s*\\}`, "gi"), (_all, a: string, b: string) => String(Number(a) / Number(b)))
    .replace(new RegExp(`\\\\sqrt\\s*\\{\\s*(${decimal})\\s*\\}`, "gi"), (_all, value: string) => String(Math.sqrt(Number(value))))
    .replace(/\\(?:boxed|mathrm|textrm|text|rm)\s*\{([^{}]*)\}/g, "$1")
    .replace(/\\Omega/g, "Ω").replace(/\\approx/g, "≈").replace(/\\[,;!]|\\\s/g, "");
}

function numbers(text: string) {
  return [...text.matchAll(/(?<![A-Za-z_\d.])[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?/gi)];
}

// Scan the unrendered template: new explicit numerical conclusions must use a result slot.
function explicitResults(answer: string, givens: string): string[] {
  const inputValues = new Set(numbers(numericText(givens)).map((match) => Number(match[0])));
  const text = numericText(answer.replace(/\{\{result:[A-Za-z][A-Za-z0-9_]*\}\}/g, ""));
  return numbers(text).filter((match) => {
    if (inputValues.has(Number(match[0]))) return false;
    const before = text.slice(0, match.index).trimEnd();
    const after = text.slice(match.index + match[0].length).trimStart();
    if (/^(?:[+*/^−-]|\\(?:times|cdot|pi|bar|sqrt|frac|rho|alpha|beta|gamma|delta|theta|lambda|sigma|eta|epsilon|omega)\b|[α-λν-ωΑ-Ψ])/.test(after)) return false;
    // Homogeneous differential equations state symbolic governing/boundary constraints.
    if (Number(match[0]) === 0 && /(?:^|[；;。\n，,])[^=；;。\n，,]*(?:∇|∂|\\(?:nabla|partial)\b)[^=；;。\n，,]*=$/.test(before) &&
      /^(?:(?:\\[)\]]|\$)\s*)?(?:[；;。，,]|$)/.test(after)) return false;
    if (/(?:当|若|令|设|取|定义)\s*[A-Za-z][A-Za-z_{}]*\s*=$/.test(before) && /^(?:时|[，,；;。])/.test(after)) return false;
    return /(?:[=≈]|约(?:为)?|等于|算得|得到|结果为|约合|\babout)$/i.test(before) ||
      /^(?:%|°|Ω|℃|瓦|焦|伏|安培|欧姆|千克|毫米|厘米|毫升|牛顿|秒|小时|倍|[kMGTmunµμ]?(?:Hz|Pa|Wb|W|V|A|F|H|S|T|J|N|Ω|ohm|K|m|s|g|L)\b)/.test(after);
  }).map((match) => match[0]);
}

export function renderAnswer(template: string, ledger: readonly LedgerEntry[], givens: string) {
  const issues: ValidationIssue[] = [];
  const byId = new Map(ledger.map((entry) => [entry.id, entry]));
  const used = new Set<string>();
  const answer = template.replace(/\{\{result:([A-Za-z][A-Za-z0-9_]*)\}\}/g, (slot, id: string) => {
    const entry = byId.get(id);
    if (!entry) { issues.push({ code: "unknown_result", resultId: id, location: slot }); return slot; }
    used.add(id);
    return entry.text;
  });
  const dependencies = new Set(ledger.flatMap((entry) => [...entry.expression.matchAll(/@([A-Za-z][A-Za-z0-9_]*)/g)].map((match) => match[1])));
  for (const entry of ledger) if (!used.has(entry.id) && !dependencies.has(entry.id)) issues.push({ code: "unused_result", resultId: entry.id, expected: `{{result:${entry.id}}}` });
  for (const actual of explicitResults(template, givens)) issues.push({ code: "unverified_literal", actual, expected: "{{result:id}}" });
  if (/\{\{|\}\}/.test(answer)) issues.push({ code: "unresolved_slot" });
  return { answer, issues };
}

export async function runTextbookDialogue(options: TextbookDialogueOptions): Promise<TextbookDialogueResult> {
  const maxTaskMs = options.maxTaskMs ?? 360_000;
  if (!Number.isSafeInteger(maxTaskMs) || maxTaskMs < 1 || maxTaskMs > 3_600_000) {
    throw new Error("maxTaskMs must be an integer from 1 to 3600000 milliseconds");
  }
  const task = createAttemptCancellation(options.signal, maxTaskMs);
  try {
    return await runDialogue({ ...options, signal: task.signal });
  } catch (error) {
    rethrowIfAborted(error, task.signal);
    throw error;
  } finally {
    task.dispose();
  }
}

async function runDialogue(options: TextbookDialogueOptions): Promise<TextbookDialogueResult> {
  const { book, scope, chapterIndexes, signal, client } = options;
  const maxTurns = validateMaxTurns(options.maxTurns ?? 3);
  const maxAttempts = validateMaxAttempts(options.maxAttempts ?? 4);
  const callMaxAttempts = validateCallMaxAttempts(options.callMaxAttempts ?? 1);
  const maxStageMs = options.maxStageMs ?? 120_000;
  if (!Number.isSafeInteger(maxStageMs) || maxStageMs < 1 || maxStageMs > 3_600_000) {
    throw new Error("maxStageMs must be an integer from 1 to 3600000 milliseconds");
  }
  if (!chapterIndexes.length) throw new Error("TEXTBOOK dialogue requires at least one chapter");
  if (scope === "single" && chapterIndexes.length !== 1) throw new Error("single TEXTBOOK dialogue requires one chapter");
  if (scope === "cross" && chapterIndexes.length < 2) throw new Error("cross TEXTBOOK dialogue requires at least two chapters");

  const targets = new Set(chapterIndexes);
  if (targets.size !== chapterIndexes.length) throw new Error("Duplicate chapter indexes in TEXTBOOK dialogue");
  const chapters = chapterIndexes.map((index) => {
    const chapter = book.chapters.find((item) => item.index === index);
    if (!chapter) throw new Error(`Chapter ${index} not found in TEXTBOOK book ${book.bookId}`);
    return { index: chapter.index, title: chapter.title, summary: nonEmpty(chapter.summary, "TEXTBOOK chapter summary") };
  });
  const precedingContext = scope === "single"
    ? book.chapters.filter((c) => c.index < chapters[0].index).slice(-3)
      .map((c) => ({ index: c.index, title: c.title, excerpt: c.summary.slice(0, 1200) }))
    : [];
  const evidence: TextbookEvidence = {
    bookTitle: book.title,
    scope,
    chapters,
    ...(precedingContext.length ? { precedingContext } : {}),
  };

  const roles = options.boundRoles ?? await loadTextbookRoles(options.promptsDir);
  const identity = sha256Hex(JSON.stringify([
    "textbook-ledger-v2",
    book,
    scope,
    chapterIndexes,
    maxTurns,
    maxAttempts,
    options.seed,
    options.runIdentity,
  ]));
  const checkpoint: TextbookDialogueCheckpoint = options.checkpoint?.version === 1 && options.checkpoint.identity === identity
    ? structuredClone(options.checkpoint)
    : { version: 1, identity, calls: [], ledgers: [] };
  const persist = () => options.onCheckpoint?.(structuredClone(checkpoint));
  const taskId = `${book.bookId}:${chapterIndexes.join("-")}`;

  const failureMeta = (error: unknown) => error instanceof PublicError
    ? { code: error.code, httpStatus: error.httpStatus, stopReason: error.stopReason }
    : {};

  async function invokeTextbookRole<TInput, TOutput>(
    role: AssembledRole<TInput, TOutput>,
    input: TInput,
    stageName: TextbookRole,
    turnNo: number,
    attemptNo: number,
  ): Promise<{ rawText: string; parsed: TOutput }> {
    throwIfAborted(signal);
    const stepKey = `${taskId}|t=${turnNo}|a=${attemptNo}|s=${stageName}|r=${role.id}`;
    const recordInvalid = (rawText: string, err: unknown) => {
      const publicErr = toPublicError(err, "model_output_invalid");
      checkpoint.invalidOutputs = [...(checkpoint.invalidOutputs ?? []), {
        key: stepKey,
        role: stageName,
        text: rawText,
        reason: publicErrorMessage(publicErr),
      }].slice(-8);
      persist();
      return publicErr;
    };

    const cached = checkpoint.calls.find((entry) => entry.key === stepKey);
    if (cached !== undefined) {
      try {
        return { rawText: cached.text, parsed: role.parse(cached.text, input) };
      } catch (error) {
        throw recordInvalid(cached.text, error);
      }
    }

    const stage = createAttemptCancellation(signal, maxStageMs);
    const started = performance.now();
    const report = (event: TextbookProgressEvent["event"], extra: Partial<TextbookProgressEvent> = {}) =>
      options.onProgress?.({ role: stageName, event, elapsedMs: Math.round(performance.now() - started), ...extra });
    report("start");
    let rawText: string;
    try {
      const result = await runWithRetry({
        usageRef: options.usageRef,
        maxAttempts: callMaxAttempts,
        delayMs: DEFAULT_CALL_RETRY_DELAY_MS,
        signal: stage.signal,
        onRetry: (attempt, _max, error) => report("retry", { attempt, ...failureMeta(error) }),
        run: () => callRole(client, role, input, {
          enforceContextBudget: true,
          timeoutMs: Math.min(maxStageMs, 120_000),
          signal: stage.signal,
        }),
      });
      rawText = result.text;
      report("complete");
    } catch (error) {
      report("failed", failureMeta(error));
      rethrowIfAborted(error, stage.signal);
      throw error;
    } finally {
      stage.dispose();
    }

    try {
      const parsed = role.parse(rawText, input);
      checkpoint.calls.push({ key: stepKey, text: rawText });
      persist();
      return { rawText, parsed };
    } catch (error) {
      throw recordInvalid(rawText, error);
    }
  }

  const messages: TextbookMessage[] = [];
  const audit: TextbookDialogueAudit = {
    bookId: book.bookId,
    scope,
    chapterIndexes: [...chapterIndexes],
    grounding: [],
    attempts: [],
    stop: "drop",
  };
  const drop = (reason: string): TextbookDialogueResult => ({ status: "drop", messages: [], audit, reason });

  const scenarioStep = await invokeTextbookRole(
    roles.scenario,
    {
      evidence,
      ...(scope === "cross" ? { bookIndex: book.chapters.map(({ index, title }) => ({ index, title })) } : {}),
      ...(options.seed ? { seed: options.seed } : {}),
    },
    "scenario",
    0,
    1,
  );
  if (hasUnsafeTextbookContent(scenarioStep.rawText)) return drop("Scenario outside supported educational domains");
  if (scenarioStep.parsed.action === "skip") return drop("No grounded scenario for the selected chapters");

  audit.grounding = scenarioStep.parsed.grounding;
  const grounded = new Set(audit.grounding.map((source) => source.chapterIndex));
  if (grounded.size !== targets.size || !chapterIndexes.every((index) => grounded.has(index))) {
    return drop("Scenario grounding does not cover the selected chapters");
  }

  let currentQuestion = scenarioStep.parsed.question;
  let currentQuantitative = scenarioStep.parsed.quantitative;
  let stopReason: "followup_stop" | "turn_limit" = "turn_limit";

  for (let turnNo = 1; turnNo <= maxTurns; turnNo++) {
    throwIfAborted(signal);
    const question = currentQuestion;
    let quantitative = currentQuantitative;
    if (hasUnsafeTextbookContent(question)) return drop("Question outside supported educational domains");
    if (!isTextbookPublicText(question)) return drop("Question contains private synthesis details");

    let ledger: LedgerEntry[] = [];
    let plan: unknown;
    let revision: Record<string, unknown> = {};
    let activeRepair: "prose" | "calculation" = "calculation";
    let passedAnswer: string | undefined;
    let lastFeedback = "";

    for (let attemptNo = 1; attemptNo <= maxAttempts; attemptNo++) {
      throwIfAborted(signal);
      let validationIssues: ValidationIssue[] = [];
      let answer = "";
      let template = "";
      let unsafeDropReason: string | undefined;

      if (quantitative && activeRepair === "calculation") {
        const planStep = await invokeTextbookRole(
          roles.plan,
          {
            evidence,
            turn: turnNo,
            attempt: attemptNo,
            grounding: audit.grounding,
            history: [...messages],
            question,
            previousPlan: plan,
            verifiedLedger: ledger,
            revision,
          },
          "plan",
          turnNo,
          attemptNo,
        );
        plan = planStep.parsed;
        try {
          ledger = executeLedger(plan, ledger);
          if (!ledger.length) validationIssues.push({ code: "missing_calculations", expected: "至少一项相关计算" });
          checkpoint.ledgers.push({ turn: turnNo, attempt: attemptNo, entries: ledger });
          persist();
        } catch (error) {
          if (!(error instanceof LedgerValidationError)) throw error;
          validationIssues = error.issues;
        }
      }

      if (!validationIssues.length) {
        const solveStep = await invokeTextbookRole(
          roles.solve,
          {
            evidence,
            turn: turnNo,
            attempt: attemptNo,
            grounding: audit.grounding,
            history: [...messages],
            question,
            quantitative,
            verifiedLedger: ledger,
            plan,
            revision,
          },
          "solve",
          turnNo,
          attemptNo,
        );
        template = solveStep.parsed;
        const rendered = renderAnswer(template, ledger, [...messages.map((m) => m.content), question].join("\n"));
        answer = rendered.answer;
        validationIssues = rendered.issues;
        if (hasUnsafeTextbookContent(answer)) {
          unsafeDropReason = "Answer outside supported educational domains";
        } else if (!isTextbookPublicText(answer)) {
          validationIssues.push({ code: "private_details", expected: "只保留面向用户的自然语言与公式" });
        }
      }

      // Host verifier short-circuit before calling LLM judge
      let decision: Review["decision"];
      let feedback: string;
      let nextRepair: "prose" | "calculation" = "prose";
      let review: TextbookReview | null = null;

      if (unsafeDropReason) {
        decision = "drop";
        feedback = unsafeDropReason;
      } else if (validationIssues.length > 0) {
        nextRepair = validationIssues.some(
          (issue) => issue.code === "unverified_literal" || issue.code === "missing_calculations",
        ) || !template
          ? "calculation"
          : "prose";
        if (nextRepair === "calculation") quantitative = true;
        decision = "revise";
        feedback = JSON.stringify(validationIssues);
      } else {
        const judgeStep = await invokeTextbookRole(
          roles.judge,
          {
            evidence,
            turn: turnNo,
            attempt: attemptNo,
            grounding: audit.grounding,
            history: [...messages],
            question,
            answer,
            verifiedLedger: [...ledger],
            plan,
          },
          "judge",
          turnNo,
          attemptNo,
        );
        review = judgeStep.parsed;
        if (hasUnsafeTextbookContent(JSON.stringify(review))) {
          decision = "drop";
          feedback = "Review outside supported educational domains";
        } else {
          decision = review.decision;
          feedback = review.feedback || review.issues.join("；");
          nextRepair = review.repair;
          if (decision !== "drop" && review.quantitative && !ledger.length) {
            decision = "revise";
            nextRepair = "calculation";
            quantitative = true;
            validationIssues.push({ code: "missing_calculations", expected: "独立审查要求定量验算" });
            feedback = JSON.stringify(validationIssues);
          } else if (
            decision === "pass" &&
            (!review.groundedChapters.length ||
              review.groundedChapters.some((i) => !targets.has(i)) ||
              (turnNo === 1 && new Set(review.groundedChapters).size !== targets.size))
          ) {
            decision = "revise";
            nextRepair = "prose";
            feedback = "结论缺少选定章节的机理支持。首轮须解释各章机理如何共同决定同一结论，追问须基于已选材料。";
          }
        }
      }

      audit.attempts.push({
        turn: turnNo,
        attempt: attemptNo,
        question,
        answer,
        ledger: [...ledger],
        validationIssues,
        review,
        decision,
        feedback,
      });
      lastFeedback = feedback;

      if (decision === "pass") {
        passedAnswer = answer;
        break;
      }
      if (decision === "drop") {
        return drop(feedback || "Answer did not pass TEXTBOOK review");
      }
      activeRepair = nextRepair;
      revision = {
        ...(template ? { previousAnswer: template } : {}),
        feedback,
        validationIssues,
        resultIds: review?.resultIds ?? [],
        repair: nextRepair,
      };
    }

    if (passedAnswer === undefined) {
      return drop(lastFeedback || "Answer did not pass TEXTBOOK review");
    }

    messages.push({ role: "user", content: question }, { role: "assistant", content: passedAnswer });

    if (turnNo < maxTurns) {
      const followupStep = await invokeTextbookRole(
        roles.followup,
        { evidence, history: [...messages] },
        "followup",
        turnNo,
        1,
      );
      if (followupStep.parsed.action === "stop") {
        stopReason = "followup_stop";
        break;
      }
      const nextQuestion = followupStep.parsed.user;
      if (messages.some((m) => m.role === "user" && m.content === nextQuestion)) {
        return drop("Repeated TEXTBOOK follow-up question");
      }
      currentQuestion = nextQuestion;
      currentQuantitative = followupStep.parsed.quantitative;
    }
  }

  audit.stop = stopReason;
  return { status: "pass", messages, audit };
}
