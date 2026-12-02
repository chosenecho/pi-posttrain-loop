import {
  createLoopSession,
  runMultiTurnLoop,
  runReviseLoop,
  type CheckpointAdapter,
  type ExecutionProfile,
  type PiRuntime,
} from "../engine/index.js";
import { createAttemptCancellation, rethrowIfAborted, throwIfAborted } from "../shared/cancellation.js";
import { nonEmpty, validateMaxAttempts, validateMaxTurns } from "../shared/schema.js";
import type { Review } from "../shared/types.js";
import { sha256Hex } from "../shared/utils.js";
import { hasUnsafeStemContent, type StemBook } from "./corpus.js";
import { executeLedger, LedgerValidationError, type LedgerEntry } from "./ledger.js";
import { isStemPublicText } from "./public-text.js";
import {
  assembleStemRoles,
  type CompiledStemRoles,
  type StemEvidence,
  type StemGrounding,
  type StemMessage,
  type StemReview,
  type StemRole,
  type StemScope,
} from "./roles.js";

export type { StemRole, StemScope };

export interface StemRoleRequest {
  role: StemRole;
  system: string;
  prompt: Record<string, unknown>;
  signal?: AbortSignal;
}
export type StemRoleRunner = (request: StemRoleRequest) => Promise<{ text: string }>;

/** Completed calls are replayed only for the exact evidence, question and protocol identity. */
export interface StemDialogueCheckpoint {
  version: 1;
  identity: string;
  calls: Array<{ key: string; text: string }>;
  invalidOutputs?: Array<{ key: string; role: StemRole; text: string; reason: string }>;
  ledgers: Array<{ turn: number; attempt: number; entries: LedgerEntry[] }>;
}

export interface StemDialogueOptions {
  book: StemBook;
  chapterIndexes: number[];
  scope: StemScope;
  runRole: StemRoleRunner;
  promptsDir?: string;
  compiledRoles?: CompiledStemRoles;
  runIdentity?: string;
  maxTurns?: number;
  maxAttempts?: number;
  maxTaskMs?: number;
  seed?: string;
  signal?: AbortSignal;
  checkpoint?: StemDialogueCheckpoint;
  onCheckpoint?: (checkpoint: StemDialogueCheckpoint) => void;
}

interface ValidationIssue { code: string; resultId?: string; location?: string; expected?: unknown; actual?: unknown }
interface Attempt {
  turn: number;
  attempt: number;
  question: string;
  answer: string;
  ledger: LedgerEntry[];
  validationIssues: ValidationIssue[];
  review: StemReview | null;
  decision: Review["decision"];
  feedback: string;
}
export interface StemDialogueAudit {
  bookId: string;
  scope: StemScope;
  chapterIndexes: number[];
  grounding: StemGrounding[];
  attempts: Attempt[];
  stop: "followup_stop" | "turn_limit" | "drop";
}
export interface StemDialogueResult {
  status: "pass" | "drop";
  messages: StemMessage[];
  audit: StemDialogueAudit;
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
      /^(?:%|°|Ω|℃|瓦|焦|伏|安培|欧姆|千克|毫米|厘米|毫升|牛顿|秒|小时|倍|[kMGTmunµμ]?(?:Hz|Pa|W|V|A|F|J|N|Ω|K|m|s|g|L)\b)/.test(after);
  }).map((match) => match[0]);
}

function renderAnswer(template: string, ledger: readonly LedgerEntry[], givens: string) {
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

function stemRoleAdapterRuntime(runRole: StemRoleRunner): PiRuntime {
  return {
    async execute(request) {
      const started = performance.now();
      const role = String(request.input.role) as StemRole;
      const response = await runRole({
        role,
        system: request.systemPrompt,
        prompt: request.input,
        signal: request.signal,
      });
      return {
        text: response.text,
        toolSteps: [],
        toolAttempts: [],
        durationMs: Math.round(performance.now() - started),
      };
    },
  };
}

const DELEGATED_STEM_PROFILE: ExecutionProfile = {
  endpoint: { baseUrl: "delegated://stem-runner", modelId: "delegated", apiKey: "EMPTY", contextWindow: 1_048_576 },
  thinkingLevel: "high",
  maxTokens: 2048,
  timeoutMs: 120_000,
};

export async function runStemDialogue(options: StemDialogueOptions): Promise<StemDialogueResult> {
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

async function runDialogue(options: StemDialogueOptions): Promise<StemDialogueResult> {
  const { book, scope, chapterIndexes, signal } = options;
  const maxTurns = validateMaxTurns(options.maxTurns ?? 3);
  const maxAttempts = validateMaxAttempts(options.maxAttempts ?? 4);
  if (!chapterIndexes.length) throw new Error("STEM dialogue requires at least one chapter");
  if (scope === "single" && chapterIndexes.length !== 1) throw new Error("single STEM dialogue requires one chapter");
  if (scope === "cross" && chapterIndexes.length < 2) throw new Error("cross STEM dialogue requires at least two chapters");

  const targets = new Set(chapterIndexes);
  if (targets.size !== chapterIndexes.length) throw new Error("Duplicate chapter indexes in STEM dialogue");
  const chapters = chapterIndexes.map((index) => {
    const chapter = book.chapters.find((item) => item.index === index);
    if (!chapter) throw new Error(`Chapter ${index} not found in STEM book ${book.bookId}`);
    return { index: chapter.index, title: chapter.title, summary: nonEmpty(chapter.summary, "STEM chapter summary") };
  });
  const precedingContext = scope === "single"
    ? book.chapters.filter((c) => c.index < chapters[0].index).slice(-3)
      .map((c) => ({ index: c.index, title: c.title, excerpt: c.summary.slice(0, 1200) }))
    : [];
  const evidence: StemEvidence = {
    bookTitle: book.title,
    scope,
    chapters,
    ...(precedingContext.length ? { precedingContext } : {}),
  };

  const roles = options.compiledRoles ?? await assembleStemRoles(options.promptsDir);
  const identity = sha256Hex(JSON.stringify([
    "stem-ledger-v2",
    book,
    scope,
    chapterIndexes,
    maxTurns,
    maxAttempts,
    options.seed,
    options.runIdentity,
  ]));
  const checkpoint: StemDialogueCheckpoint = options.checkpoint?.version === 1 && options.checkpoint.identity === identity
    ? structuredClone(options.checkpoint)
    : { version: 1, identity, calls: [], ledgers: [] };
  const persist = () => options.onCheckpoint?.(structuredClone(checkpoint));

  const checkpointAdapter: CheckpointAdapter = {
    get(stepKey) {
      const saved = checkpoint.calls.find((entry) => entry.key === stepKey);
      return saved ? { roleId: "", rawOutput: saved.text } : undefined;
    },
    save(stepKey, record) {
      checkpoint.calls.push({ key: stepKey, text: record.rawOutput });
      persist();
    },
    recordInvalid(stepKey, record) {
      const role = record.roleId.replace(/^stem\./, "") as StemRole;
      checkpoint.invalidOutputs = [...(checkpoint.invalidOutputs ?? []), {
        key: stepKey,
        role,
        text: record.rawOutput,
        reason: record.reason,
      }].slice(-8);
      persist();
    },
  };

  const session = createLoopSession({
    taskId: `${book.bookId}:${chapterIndexes.join("-")}`,
    runtime: stemRoleAdapterRuntime(options.runRole),
    policy: {
      maxTurns,
      maxRevisions: maxAttempts - 1,
      resolveExecution: () => DELEGATED_STEM_PROFILE,
    },
    signal,
    checkpoint: checkpointAdapter,
  });

  const messages: StemMessage[] = [];
  const audit: StemDialogueAudit = {
    bookId: book.bookId,
    scope,
    chapterIndexes: [...chapterIndexes],
    grounding: [],
    attempts: [],
    stop: "drop",
  };
  const drop = (reason: string): StemDialogueResult => ({ status: "drop", messages: [], audit, reason });

  const scenarioStep = await session.invoke(
    roles.scenario,
    {
      evidence,
      ...(scope === "cross" ? { bookIndex: book.chapters.map(({ index, title }) => ({ index, title })) } : {}),
      ...(options.seed ? { seed: options.seed } : {}),
    },
    { stage: "scenario", turnNo: 0, attemptNo: 1 },
  );
  if (hasUnsafeStemContent(scenarioStep.rawText)) return drop("Scenario outside supported educational domains");
  if (scenarioStep.parsed.action === "skip") return drop("No grounded scenario for the selected chapters");

  audit.grounding = scenarioStep.parsed.grounding;
  const grounded = new Set(audit.grounding.map((source) => source.chapterIndex));
  if (grounded.size !== targets.size || !chapterIndexes.every((index) => grounded.has(index))) {
    return drop("Scenario grounding does not cover the selected chapters");
  }

  interface TurnInput { question: string; quantitative: boolean }
  interface AttemptArtifact {
    answer: string;
    template: string;
    plan: unknown;
    ledger: LedgerEntry[];
    validationIssues: ValidationIssue[];
    unsafeDropReason?: string;
  }

  const loopResult = await runMultiTurnLoop<TurnInput, { question: string; answer: string }>({
    maxTurns,
    initialInput: { question: scenarioStep.parsed.question, quantitative: scenarioStep.parsed.quantitative },
    signal,
    runTurn: async ({ turnNo, input }) => {
      const { question } = input;
      let quantitative = input.quantitative;
      if (hasUnsafeStemContent(question)) return { status: "abort", reason: "Question outside supported educational domains" };
      if (!isStemPublicText(question)) return { status: "abort", reason: "Question contains private synthesis details" };

      let ledger: LedgerEntry[] = [];
      let plan: unknown;
      let revision: Record<string, unknown> = {};

      const reviseResult = await runReviseLoop<AttemptArtifact, StemReview | null, "prose" | "calculation">({
        maxAttempts,
        signal,
        produce: async ({ attemptNo, repair }) => {
          const activeRepair = repair ?? "calculation";
          let validationIssues: ValidationIssue[] = [];
          let answer = "";
          let template = "";

          if (quantitative && activeRepair === "calculation") {
            const planStep = await session.invoke(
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
              { stage: "plan", turnNo, attemptNo },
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
            const solveStep = await session.invoke(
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
              { stage: "solve", turnNo, attemptNo },
            );
            template = solveStep.parsed;
            const rendered = renderAnswer(template, ledger, [...messages.map((m) => m.content), question].join("\n"));
            answer = rendered.answer;
            validationIssues = rendered.issues;
            if (hasUnsafeStemContent(answer)) {
              return { answer, template, plan, ledger: [...ledger], validationIssues, unsafeDropReason: "Answer outside supported educational domains" };
            }
            if (!isStemPublicText(answer)) {
              validationIssues.push({ code: "private_details", expected: "只保留面向用户的自然语言与公式" });
            }
          }

          return { answer, template, plan, ledger: [...ledger], validationIssues };
        },
        hostVerify: ({ artifact }) => {
          if (artifact.unsafeDropReason) {
            return { decision: "drop", feedback: artifact.unsafeDropReason, review: null };
          }
          if (artifact.validationIssues.length > 0) {
            const repair: "calculation" | "prose" = artifact.validationIssues.some(
              (issue) => issue.code === "unverified_literal" || issue.code === "missing_calculations",
            ) || !artifact.template
              ? "calculation"
              : "prose";
            if (repair === "calculation") quantitative = true;
            return {
              decision: "revise",
              feedback: JSON.stringify(artifact.validationIssues),
              repair,
              review: null,
            };
          }
          return { decision: "pass" };
        },
        judge: async ({ attemptNo, artifact }) => {
          const judgeStep = await session.invoke(
            roles.judge,
            {
              evidence,
              turn: turnNo,
              attempt: attemptNo,
              grounding: audit.grounding,
              history: [...messages],
              question,
              answer: artifact.answer,
              verifiedLedger: artifact.ledger,
              plan: artifact.plan,
            },
            { stage: "judge", turnNo, attemptNo },
          );
          const review = judgeStep.parsed;
          if (hasUnsafeStemContent(JSON.stringify(review))) {
            return { decision: "drop", feedback: "Review outside supported educational domains", review };
          }
          let decision = review.decision;
          let feedback = review.feedback || review.issues.join("；");
          let repair = review.repair;
          if (decision !== "drop" && review.quantitative && !artifact.ledger.length) {
            decision = "revise";
            repair = "calculation";
            quantitative = true;
            artifact.validationIssues.push({ code: "missing_calculations", expected: "独立审查要求定量验算" });
            feedback = JSON.stringify(artifact.validationIssues);
          } else if (
            decision === "pass" &&
            (!review.groundedChapters.length ||
              review.groundedChapters.some((i) => !targets.has(i)) ||
              (turnNo === 1 && new Set(review.groundedChapters).size !== targets.size))
          ) {
            decision = "revise";
            repair = "prose";
            feedback = "结论缺少选定章节的机理支持。首轮须解释各章机理如何共同决定同一结论，追问须基于已选材料。";
          }
          return { decision, feedback, repair, review };
        },
        onAttemptComplete: ({ attemptNo, artifact, evaluation }) => {
          if (!artifact) return;
          audit.attempts.push({
            turn: turnNo,
            attempt: attemptNo,
            question,
            answer: artifact.answer,
            ledger: artifact.ledger,
            validationIssues: artifact.validationIssues,
            review: evaluation.review ?? null,
            decision: evaluation.decision,
            feedback: evaluation.feedback ?? "",
          });
          if (evaluation.decision === "revise") {
            revision = {
              ...(artifact.template ? { previousAnswer: artifact.template } : {}),
              feedback: evaluation.feedback ?? "",
              validationIssues: artifact.validationIssues,
              resultIds: evaluation.review?.resultIds ?? [],
              repair: evaluation.repair ?? "prose",
            };
          }
        },
      });

      if (reviseResult.status !== "pass" || !reviseResult.artifact) {
        return {
          status: "abort",
          reason: reviseResult.finalEvaluation?.feedback || "Answer did not pass STEM review",
        };
      }
      messages.push({ role: "user", content: question }, { role: "assistant", content: reviseResult.artifact.answer });
      return { status: "pass", result: { question, answer: reviseResult.artifact.answer } };
    },
    decideNext: async ({ turnNo }) => {
      const followupStep = await session.invoke(
        roles.followup,
        { evidence, history: [...messages] },
        { stage: "followup", turnNo, attemptNo: 1 },
      );
      if (followupStep.parsed.action === "stop") {
        return { action: "stop", reason: "followup_stop" };
      }
      const nextQuestion = followupStep.parsed.user;
      if (messages.some((m) => m.role === "user" && m.content === nextQuestion)) {
        return { action: "stop", reason: "duplicate_followup" };
      }
      return {
        action: "continue",
        nextInput: { question: nextQuestion, quantitative: followupStep.parsed.quantitative },
      };
    },
  });

  if (loopResult.status === "aborted") {
    return drop(loopResult.reason || "Answer did not pass STEM review");
  }
  if (loopResult.reason === "duplicate_followup") {
    return drop("Repeated STEM follow-up question");
  }
  audit.stop = loopResult.stopReason === "decider_stop" ? "followup_stop" : "turn_limit";
  return { status: "pass", messages, audit };
}
