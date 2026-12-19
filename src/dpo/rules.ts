import { countContentChars } from "../cot/checks.js";
import type { SftProfile } from "../shared/types.js";
import { normalizeText } from "../shared/utils.js";

export interface SplitThinkResult {
  readonly thinking: string | null;
  readonly answer: string;
  /** Canonical inline form: `<think>\n...\n</think>\n\nanswer` when thinking exists, else trimmed answer. */
  readonly inlineText: string;
  readonly thinkTagMalformed: boolean;
}

export interface DpoRuleConfig {
  /** Max allowed `<think>` character count (non-whitespace) before flagging as runaway. */
  readonly maxThinkChars: number;
  /** Minimum consecutive repeated n-gram occurrences to flag as a repetition loop. */
  readonly repetitionWindow: number;
  readonly repetitionMinRepeats: number;
}

export const DEFAULT_DPO_RULE_CONFIG: DpoRuleConfig = {
  maxThinkChars: 2500,
  repetitionWindow: 24,
  repetitionMinRepeats: 3,
};

export interface DpoSampleRuleResult {
  readonly broken: boolean;
  readonly brokenReasons: string[];
  readonly thinkTagMalformed: boolean;
  readonly hasThinking: boolean;
  readonly thinkingCharCount: number;
  readonly thinkRunaway: boolean;
  readonly thinkRepetitive: boolean;
  readonly answerCharCount: number;
  readonly answerRepetitive: boolean;
  readonly markdownHits: string[];
  readonly aiClicheHits: string[];
  readonly metaLeakHits: string[];
  readonly lengthInBounds: boolean;
  readonly ruleIssues: string[];
  /** Whether this sample passes deterministic gates required for a `chosen` candidate. */
  readonly eligibleChosenByRules: boolean;
}

const PROFILE_ANSWER_BOUNDS: Record<SftProfile, { min: number; max: number }> = {
  short: { min: 40, max: 420 },
  medium: { min: 140, max: 720 },
  long: { min: 300, max: 1400 },
  xlong: { min: 500, max: 2600 },
  trap: { min: 80, max: 1000 },
  todo: { min: 80, max: 1200 },
  clarify: { min: 40, max: 600 },
};

const MARKDOWN_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "markdown_heading", regex: /(?:^|\n)\s*#{1,6}\s+\S/ },
  { label: "markdown_bullet", regex: /(?:^|\n)\s*[-*•]\s+\S/ },
  { label: "markdown_ordered_list", regex: /(?:^|\n)\s*\d+[.)、]\s+\S/ },
  { label: "markdown_bold", regex: /\*\*[^*\n]{2,40}\*\*/ },
  { label: "markdown_code_fence", regex: /```/ },
];

const AI_CLICHE_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "综上所述", regex: /综上所述/ },
  { label: "总而言之", regex: /总而言之/ },
  { label: "值得注意的是", regex: /值得注意的是/ },
  { label: "需要辩证地看待", regex: /(?:需要|应该|要)辩证地?看待/ },
  { label: "一方面另一方面", regex: /一方面[\s\S]{0,160}另一方面/ },
  { label: "各有道理", regex: /各有各的道理|各有道理/ },
  { label: "因人而异", regex: /这?(?:件事|个问题)?因人而异/ },
  { label: "作为AI", regex: /作为(?:一个)?(?:AI|人工智能|语言模型|助手)/i },
  { label: "诚然但是", regex: /诚然[\s\S]{0,80}(?:但是|然而|不过)/ },
  { label: "不可否认", regex: /不可否认的是/ },
  { label: "希望以上建议", regex: /希望(?:以上|这些)(?:内容|分析|建议)?(?:对你有帮助|能帮到你)/ },
];

const META_LEAK_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "作者认为", regex: /作者(?:认为|指出|提到|强调|说)/ },
  { label: "视频里说", regex: /(?:视频|原稿|文章|文本|材料)(?:里|中)(?:说|提到|认为|指出)/ },
  { label: "博主认为", regex: /博主(?:认为|指出|提到|说)/ },
];

/**
 * Splits a reasoning model's output into `(thinking, answer)` and builds the canonical inline form.
 * Supports both inline `<think>...</think>` blocks and separate `reasoning_content` API fields.
 */
export function splitThinkAndAnswer(
  rawContent: string,
  separateReasoning?: string | null,
): SplitThinkResult {
  const normalizedContent = normalizeText(rawContent).trim();
  const normalizedReasoning =
    typeof separateReasoning === "string" && separateReasoning.trim().length > 0
      ? normalizeText(separateReasoning).trim()
      : null;

  const openMatches = [...normalizedContent.matchAll(/<think>/gi)];
  const closeMatches = [...normalizedContent.matchAll(/<\/think>/gi)];

  if (openMatches.length === 0 && closeMatches.length === 0) {
    const answer = normalizedContent;
    const inlineText = normalizedReasoning
      ? `<think>\n${normalizedReasoning}\n</think>\n\n${answer}`
      : answer;
    return {
      thinking: normalizedReasoning,
      answer,
      inlineText,
      thinkTagMalformed: false,
    };
  }

  // Must have exactly one <think>...</think> block in valid order.
  if (openMatches.length !== 1 || closeMatches.length !== 1) {
    return {
      thinking: normalizedReasoning,
      answer: normalizedContent.replace(/<\/?think>/gi, "").trim(),
      inlineText: normalizedContent,
      thinkTagMalformed: true,
    };
  }

  const openIdx = openMatches[0]!.index!;
  const closeIdx = closeMatches[0]!.index!;
  if (closeIdx < openIdx) {
    return {
      thinking: normalizedReasoning,
      answer: normalizedContent.replace(/<\/?think>/gi, "").trim(),
      inlineText: normalizedContent,
      thinkTagMalformed: true,
    };
  }

  const innerThink = normalizedContent.slice(openIdx + "<think>".length, closeIdx).trim();
  const beforeThink = normalizedContent.slice(0, openIdx).trim();
  const afterThink = normalizedContent.slice(closeIdx + "</think>".length).trim();

  // Leading non-empty prose before <think> indicates broken formatting.
  const thinkTagMalformed = beforeThink.length > 0;
  const thinking = innerThink.length > 0 ? innerThink : normalizedReasoning;
  const answer = afterThink;
  const inlineText = thinking
    ? `<think>\n${thinking}\n</think>\n\n${answer}`
    : answer;

  return {
    thinking,
    answer,
    inlineText,
    thinkTagMalformed,
  };
}

/**
 * Detects obvious repetition loops (e.g., stuck thinking or degenerated answer tails)
 * by checking whether any normalized substring of length `window` appears at least `minRepeats` times.
 */
export function hasRepetitionLoop(
  text: string,
  window = DEFAULT_DPO_RULE_CONFIG.repetitionWindow,
  minRepeats = DEFAULT_DPO_RULE_CONFIG.repetitionMinRepeats,
): boolean {
  const compact = text.replace(/\s+/g, "");
  if (compact.length < window * minRepeats) return false;
  const counts = new Map<string, number>();
  const step = Math.max(1, Math.floor(window / 3));
  for (let i = 0; i <= compact.length - window; i += step) {
    const gram = compact.slice(i, i + window);
    const next = (counts.get(gram) ?? 0) + 1;
    if (next >= minRepeats) return true;
    counts.set(gram, next);
  }
  return false;
}

export function evaluateDpoSampleRules(options: {
  rawContent: string;
  separateReasoning?: string | null;
  sourceProfile: SftProfile | "production" | "direct";
  config?: Partial<DpoRuleConfig>;
}): { split: SplitThinkResult; rules: DpoSampleRuleResult } {
  const cfg: DpoRuleConfig = { ...DEFAULT_DPO_RULE_CONFIG, ...options.config };
  const split = splitThinkAndAnswer(options.rawContent, options.separateReasoning);

  const brokenReasons: string[] = [];
  if (split.thinkTagMalformed) brokenReasons.push("think_tag_malformed");
  if (!split.answer.trim()) brokenReasons.push("empty_answer");
  const broken = brokenReasons.length > 0;

  const hasThinking = split.thinking !== null && split.thinking.trim().length > 0;
  const thinkingCharCount = split.thinking ? countContentChars(split.thinking) : 0;
  const thinkRepetitive = split.thinking
    ? hasRepetitionLoop(split.thinking, cfg.repetitionWindow, cfg.repetitionMinRepeats)
    : false;
  const thinkRunaway = thinkingCharCount > cfg.maxThinkChars || thinkRepetitive;

  const answerCharCount = countContentChars(split.answer);
  const answerRepetitive = hasRepetitionLoop(split.answer, cfg.repetitionWindow, cfg.repetitionMinRepeats);

  const markdownHits = MARKDOWN_PATTERNS.filter((p) => p.regex.test(split.answer)).map((p) => p.label);
  const aiClicheHits = AI_CLICHE_PATTERNS.filter((p) => p.regex.test(split.answer)).map((p) => p.label);
  const metaLeakHits = META_LEAK_PATTERNS.filter((p) => p.regex.test(split.answer)).map((p) => p.label);

  const bounds = PROFILE_ANSWER_BOUNDS[options.sourceProfile === "production" || options.sourceProfile === "direct" ? "medium" : options.sourceProfile] ?? PROFILE_ANSWER_BOUNDS.medium;
  const lengthInBounds = answerCharCount >= bounds.min && answerCharCount <= bounds.max;

  const ruleIssues: string[] = [];
  if (broken) ruleIssues.push(...brokenReasons);
  if (thinkingCharCount > cfg.maxThinkChars) ruleIssues.push(`think_too_long:${thinkingCharCount}`);
  if (thinkRepetitive) ruleIssues.push("think_repetition_loop");
  if (answerRepetitive) ruleIssues.push("answer_repetition_loop");
  if (markdownHits.length > 0) ruleIssues.push(`markdown:${markdownHits.join(",")}`);
  if (aiClicheHits.length > 0) ruleIssues.push(`ai_cliche:${aiClicheHits.join(",")}`);
  if (metaLeakHits.length > 0) ruleIssues.push(`meta_leak:${metaLeakHits.join(",")}`);
  if (!lengthInBounds) ruleIssues.push(`length_out_of_bounds:${answerCharCount}[${bounds.min}-${bounds.max}]`);

  // Note: `aiClicheHits` is passed into `ruleIssues` for `dpo.screen` to judge in context
  // (since a sharp answer may quote and criticize phrases like "各有道理" or "一方面...另一方面").
  const eligibleChosenByRules =
    !broken &&
    !thinkRunaway &&
    !answerRepetitive &&
    markdownHits.length === 0 &&
    metaLeakHits.length === 0;

  return {
    split,
    rules: {
      broken,
      brokenReasons,
      thinkTagMalformed: split.thinkTagMalformed,
      hasThinking,
      thinkingCharCount,
      thinkRunaway,
      thinkRepetitive,
      answerCharCount,
      answerRepetitive,
      markdownHits,
      aiClicheHits,
      metaLeakHits,
      lengthInBounds,
      ruleIssues,
      eligibleChosenByRules,
    },
  };
}
