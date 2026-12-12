import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { PiClient, ToolRuntimeHooks } from "../engine/index.js";
import { createCallBudget } from "../shared/call-budget.js";
import { createQuestionAgentTool, createQuestionnaireAgentTool, createTodoAgentTool } from "../shared/pi-tools.js";
import type { QuestionMode, QuestionTaskSpec, SftProfile } from "../shared/types.js";
import {
  createMagpieWebSearchRunner,
  createWebSearchAgentTool,
  type CreateWebSearchToolOptions,
  type WebSearchRunner,
} from "../shared/web-search.js";
import type { SftAnswerContext } from "./roles.js";
import type { DataMakerStore } from "./store/index.js";

// --- Question persistence tool (`save_questions`) ---

export interface SaveReceipt {
  video_id: string;
  saved_count: number;
  skipped_count: number;
}

export interface NormalizedQuestionEntry {
  question: string;
  questionMode: QuestionMode;
  taskSpec: QuestionTaskSpec | null;
}

export function inferQuestionModeFromProfile(profile?: SftProfile | string): QuestionMode {
  if (profile === "todo") return "todo_plan";
  if (profile === "clarify") return "clarify_question";
  return "direct";
}

function normalizeStringArrayField(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = raw
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
  return cleaned.length > 0 ? cleaned : undefined;
}

function validateSaveQuestionsInput(
  input: unknown,
  expectedVideoId: string,
  defaultMode: QuestionMode,
  profile?: SftProfile | string,
): NormalizedQuestionEntry[] {
  if (!input || typeof input !== "object" || !("video_id" in input) || input.video_id !== expectedVideoId) {
    throw new Error("video_id 必须与本篇文稿一致");
  }
  if (!("questions" in input) || !Array.isArray(input.questions)) {
    throw new Error("questions 必须是非空问题数组，也可为空数组");
  }

  return input.questions.map((item, idx) => {
    if (typeof item === "string") {
      const q = item.trim();
      if (!q) throw new Error(`questions[${idx}] 必须是非空问题字符串`);
      return {
        question: q,
        questionMode: defaultMode,
        taskSpec: profile ? { profile: profile as SftProfile } : null,
      };
    }

    if (item && typeof item === "object" && !Array.isArray(item)) {
      const obj = item as {
        question?: unknown;
        expected_phases?: unknown;
        missing_slots?: unknown;
        hidden_user_persona?: unknown;
        difficulty?: unknown;
      };
      if (typeof obj.question !== "string" || !obj.question.trim()) {
        throw new Error(`questions[${idx}].question 必须是非空问题字符串`);
      }
      const question = obj.question.trim();
      const expectedPhases = normalizeStringArrayField(obj.expected_phases);
      const missingSlots = normalizeStringArrayField(obj.missing_slots);
      const hiddenUserPersona = typeof obj.hidden_user_persona === "string" && obj.hidden_user_persona.trim()
        ? obj.hidden_user_persona.trim()
        : undefined;
      const difficulty = obj.difficulty === "easy" || obj.difficulty === "medium" || obj.difficulty === "hard"
        ? obj.difficulty
        : undefined;

      const taskSpec: QuestionTaskSpec = {
        ...(profile ? { profile: profile as SftProfile } : {}),
        ...(difficulty ? { difficulty } : {}),
        ...(expectedPhases ? { expected_phases: expectedPhases } : {}),
        ...(missingSlots ? { missing_slots: missingSlots } : {}),
        ...(hiddenUserPersona ? { hidden_user_persona: hiddenUserPersona } : {}),
      };

      return {
        question,
        questionMode: defaultMode,
        taskSpec: Object.keys(taskSpec).length > 0 ? taskSpec : null,
      };
    }

    throw new Error(`questions[${idx}] 必须是非空问题字符串或任务契约对象`);
  });
}

function saveQuestionsParameters(
  expectedVideoId: string,
  maxQuestions?: number,
  questionMode: QuestionMode = "direct",
) {
  if (questionMode === "todo_plan") {
    return {
      type: "object",
      properties: {
        video_id: { type: "string", const: expectedVideoId },
        questions: {
          type: "array",
          items: {
            anyOf: [
              { type: "string", minLength: 1 },
              {
                type: "object",
                properties: {
                  question: { type: "string", minLength: 1, description: "多阶段长流程问题正文" },
                  expected_phases: {
                    type: "array",
                    items: { type: "string", minLength: 1 },
                    description: "预计需要拆解的 3–5 个关键分析子阶段（仅供质检参考）",
                  },
                },
                required: ["question"],
              },
            ],
          },
          ...(maxQuestions !== undefined ? { maxItems: maxQuestions } : {}),
        },
      },
      required: ["video_id", "questions"],
      additionalProperties: false,
    };
  }

  if (questionMode === "clarify_question") {
    return {
      type: "object",
      properties: {
        video_id: { type: "string", const: expectedVideoId },
        questions: {
          type: "array",
          items: {
            anyOf: [
              { type: "string", minLength: 1 },
              {
                type: "object",
                properties: {
                  question: { type: "string", minLength: 1, description: "故意剥离了关键边界条件的表面模糊提问" },
                  missing_slots: {
                    type: "array",
                    items: { type: "string", minLength: 1 },
                    description: "被剥离的 1–3 个决定判断走向的核心缺失维度",
                  },
                  hidden_user_persona: {
                    type: "string",
                    minLength: 1,
                    description: "提问者被隐藏的真实处境与背景设定（当回答者调用 question/questionnaire 追问时，用户模拟器依此应答）",
                  },
                },
                required: ["question", "hidden_user_persona"],
              },
            ],
          },
          ...(maxQuestions !== undefined ? { maxItems: maxQuestions } : {}),
        },
      },
      required: ["video_id", "questions"],
      additionalProperties: false,
    };
  }

  return {
    type: "object",
    properties: {
      video_id: { type: "string", const: expectedVideoId },
      questions: {
        type: "array",
        items: { type: "string", minLength: 1 },
        ...(maxQuestions !== undefined ? { maxItems: maxQuestions } : {}),
      },
    },
    required: ["video_id", "questions"],
    additionalProperties: false,
  };
}

/** Creates the `save_questions` Pi tool that atomically inserts normalized questions into SQLite. */
export function createSaveQuestionsTool(
  store: DataMakerStore,
  materialId: number,
  expectedVideoId: string,
  generationRunId: number,
  onSaved: (receipt: SaveReceipt) => void,
  options: { maxQuestions?: number; profile?: SftProfile | string; questionMode?: QuestionMode } = {},
): AgentTool {
  const maxQuestions = options.maxQuestions;
  const questionMode = options.questionMode ?? inferQuestionModeFromProfile(options.profile);
  return {
    name: "save_questions",
    label: "保存问题",
    description: maxQuestions !== undefined
      ? `将本篇文稿的问题（或带隐藏设定/阶段契约的问题对象）数组保存到统一 SQLite（本篇最多保存 ${maxQuestions} 题），返回实际新增和跳过的数量。`
      : "将本篇文稿的问题数组保存到统一 SQLite，返回实际新增和跳过重复的数量。",
    parameters: saveQuestionsParameters(expectedVideoId, maxQuestions, questionMode),
    async execute(_toolCallId, input) {
      const entries = validateSaveQuestionsInput(input, expectedVideoId, questionMode, options.profile);
      const savedCount = store.insertQuestions(
        entries.map((entry) => ({ ...entry, materialId, generationRunId })),
        maxQuestions,
      );
      const receipt: SaveReceipt = {
        video_id: expectedVideoId,
        saved_count: savedCount,
        skipped_count: entries.length - savedCount,
      };
      onSaved(receipt);
      return { content: [{ type: "text", text: JSON.stringify(receipt) }], details: receipt };
    },
  };
}

// --- Answer dynamic tool assembly (`web_search`, `todo`, `question` / `questionnaire`) ---

export interface SftAnswerToolDeps {
  readonly profile?: SftProfile;
  readonly webSearchRunner?: WebSearchRunner;
  readonly enableSearch?: boolean;
  readonly maxSearchCalls?: number;
  readonly searchCount?: number;
  readonly searchContextSize?: CreateWebSearchToolOptions["searchContextSize"];
  readonly maxTodoCalls?: number;
  readonly maxClarifyCalls?: number;
  readonly simulatorClient?: PiClient;
  readonly extraTools?: (ctx: SftAnswerContext, hooks: ToolRuntimeHooks) => readonly AgentTool[];
}

/** Tiered per-turn `web_search` call budget by profile: 1 for short/trap, 2 for medium/long/xlong, 3 for tool profiles. */
export function defaultMaxSearchCallsForProfile(profile?: SftProfile): number {
  if (profile === "short" || profile === "trap") return 1;
  if (profile === "medium" || profile === "long" || profile === "xlong") return 2;
  return 3;
}

export function resolveSftToolMounts(
  profileName: SftProfile | undefined,
  questionMode: QuestionMode | undefined,
): { mountTodo: boolean; mountClarify: boolean } {
  const modeFromProfile = inferQuestionModeFromProfile(profileName);
  return {
    mountTodo: modeFromProfile === "todo_plan" || questionMode === "todo_plan",
    mountClarify: modeFromProfile === "clarify_question" || questionMode === "clarify_question",
  };
}

export function computeSftAnswerMaxToolRounds(
  ctx: Pick<SftAnswerContext, "questionMode">,
  deps: SftAnswerToolDeps | undefined,
): number {
  if (!deps) return 0;
  const maxSearchCalls = Math.max(1, Math.floor(deps.maxSearchCalls ?? defaultMaxSearchCallsForProfile(deps.profile)));
  const maxTodoCalls = Math.max(1, Math.floor(deps.maxTodoCalls ?? 12));
  const maxClarifyCalls = Math.max(1, Math.floor(deps.maxClarifyCalls ?? 1));
  const { mountTodo, mountClarify } = resolveSftToolMounts(deps.profile, ctx.questionMode);
  const enableSearch = deps.enableSearch ?? Boolean(deps.webSearchRunner);
  if (!mountTodo && !mountClarify && !(enableSearch && deps.webSearchRunner) && !deps.extraTools) {
    return 0;
  }
  return (mountTodo ? maxTodoCalls : 0) + (mountClarify ? maxClarifyCalls : 0) + (enableSearch && deps.webSearchRunner ? maxSearchCalls : 0) + 2;
}

export function buildSftAnswerTools(
  ctx: SftAnswerContext,
  deps: SftAnswerToolDeps | undefined,
  hooks: ToolRuntimeHooks,
): AgentTool[] {
  if (!deps) return [];
  const tools: AgentTool[] = [];
  const maxSearchCalls = Math.max(1, Math.floor(deps.maxSearchCalls ?? defaultMaxSearchCallsForProfile(deps.profile)));
  const maxTodoCalls = Math.max(1, Math.floor(deps.maxTodoCalls ?? 12));
  const maxClarifyCalls = Math.max(1, Math.floor(deps.maxClarifyCalls ?? 1));
  const enableSearch = deps.enableSearch ?? Boolean(deps.webSearchRunner);
  const { mountTodo, mountClarify } = resolveSftToolMounts(deps.profile, ctx.questionMode);

  if (enableSearch && deps.webSearchRunner) {
    tools.push(
      createWebSearchAgentTool(deps.webSearchRunner, {
        maxCalls: maxSearchCalls,
        count: deps.searchCount,
        searchContextSize: deps.searchContextSize,
        onCallStep: hooks.recordCallStep,
        signal: hooks.signal,
      }),
    );
  }
  if (mountTodo) {
    tools.push(createTodoAgentTool({ maxCalls: maxTodoCalls, onCallStep: hooks.recordCallStep, signal: hooks.signal }));
  }
  if (mountClarify) {
    // `question` and `questionnaire` share one non-refundable allowance.
    const budget = createCallBudget(maxClarifyCalls);
    const simulatorContext = {
      question: ctx.question,
      material: ctx.material,
      hiddenUserPersona: ctx.taskSpec?.hidden_user_persona,
      missingSlots: ctx.taskSpec?.missing_slots,
      client: deps.simulatorClient,
      signal: hooks.signal,
    };
    const toolOptions = {
      maxCalls: maxClarifyCalls,
      budget,
      context: simulatorContext,
      onCallStep: hooks.recordCallStep,
      signal: hooks.signal,
    };
    tools.push(createQuestionAgentTool(toolOptions), createQuestionnaireAgentTool(toolOptions));
  }
  if (deps.extraTools) {
    tools.push(...deps.extraTools(ctx, hooks));
  }
  return tools;
}

/** Builds default runtime answer tool deps from workflow options. */
export function resolveDefaultSftAnswerTools(options: {
  profile?: SftProfile;
  enableSearch?: boolean;
  maxSearchCalls?: number;
  webSearchRunner?: WebSearchRunner;
  simulatorClient: PiClient;
}): SftAnswerToolDeps | undefined {
  const enableSearch = options.enableSearch ?? true;
  const isToolProfile = options.profile === "todo" || options.profile === "clarify";
  const effectiveSearch = enableSearch;
  if (!isToolProfile && !effectiveSearch) return undefined;
  return {
    profile: options.profile,
    enableSearch: effectiveSearch,
    ...(effectiveSearch ? { maxSearchCalls: options.maxSearchCalls ?? defaultMaxSearchCallsForProfile(options.profile) } : {}),
    webSearchRunner: effectiveSearch ? (options.webSearchRunner ?? createMagpieWebSearchRunner()) : undefined,
    simulatorClient: options.simulatorClient,
  };
}
