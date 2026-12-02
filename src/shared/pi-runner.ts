import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  createPiRuntime,
  formatRoleThinkingLevels,
  readDefaultExecutionConfig,
  type ExecutionProfile,
  type PiRuntime,
  type ThinkingLevel,
  type ToolsFactory,
} from "../engine/index.js";
import { resolveApiEndpoint } from "./api-config.js";
import type {
  RoleRequest,
  RoleRunner,
  SearchAnswerResult,
  SearchAnswerRunner,
  ToolStep,
} from "./types.js";
import { createWebSearchAgentTool, type CreateWebSearchToolOptions, type WebSearchRunner } from "./web-search.js";

export type { ThinkingLevel };
export { formatRoleThinkingLevels };

export interface PiConfig {
  baseUrl: string;
  modelId: string;
  apiKey: string;
  maxTokens: number;
  contextWindow: number;
  timeoutMs: number;
  /** Minimum interval in ms between consecutive outgoing requests to the same baseUrl (0 disables pacing). */
  minIntervalMs?: number;
  thinkingLevel?: ThinkingLevel;
  /** Generic per-role thinking level overrides keyed by any role ID (e.g. "synth.judge", "stem.plan"). */
  roleThinkingLevels?: Record<string, ThinkingLevel>;
}

export type SanitizedPiConfig = Omit<PiConfig, "apiKey">;

export function sanitizePiConfig(config: PiConfig): SanitizedPiConfig {
  const { apiKey: _apiKey, ...rest } = config;
  return rest;
}

export function piConfigToExecutionProfile(
  config: PiConfig,
  roleId?: string,
  overrides: Partial<Omit<ExecutionProfile, "endpoint">> = {},
): ExecutionProfile {
  const shortRoleId = roleId && roleId.includes(".") ? roleId.slice(roleId.indexOf(".") + 1) : undefined;
  const roleThinking = roleId
    ? (config.roleThinkingLevels?.[roleId] ?? (shortRoleId ? config.roleThinkingLevels?.[shortRoleId] : undefined))
    : undefined;
  return {
    endpoint: {
      baseUrl: config.baseUrl,
      modelId: config.modelId,
      apiKey: config.apiKey,
      contextWindow: config.contextWindow,
      minIntervalMs: config.minIntervalMs,
    },
    maxTokens: overrides.maxTokens ?? config.maxTokens,
    timeoutMs: overrides.timeoutMs ?? config.timeoutMs,
    thinkingLevel: overrides.thinkingLevel ?? roleThinking ?? config.thinkingLevel ?? "high",
    ...(overrides.maxToolRounds !== undefined ? { maxToolRounds: overrides.maxToolRounds } : {}),
    ...(overrides.stopAfterToolReceipt !== undefined ? { stopAfterToolReceipt: overrides.stopAfterToolReceipt } : {}),
    ...(overrides.enforceContextBudget !== undefined ? { enforceContextBudget: overrides.enforceContextBudget } : {}),
  };
}

export function readPiConfig(env: NodeJS.ProcessEnv = process.env): PiConfig {
  const cfg = readDefaultExecutionConfig(env);
  return {
    apiKey: cfg.endpoint.apiKey,
    modelId: cfg.endpoint.modelId,
    baseUrl: cfg.endpoint.baseUrl,
    maxTokens: cfg.maxTokens,
    contextWindow: cfg.endpoint.contextWindow,
    thinkingLevel: cfg.thinkingLevel,
    ...(cfg.roleThinkingLevels ? { roleThinkingLevels: { ...cfg.roleThinkingLevels } } : {}),
    timeoutMs: cfg.timeoutMs,
    minIntervalMs: cfg.endpoint.minIntervalMs,
  };
}

/** Evaluation roles may inherit credentials only for the same API root. */
export function readEvalPiConfig(env: NodeJS.ProcessEnv = process.env): PiConfig {
  const endpoint = resolveApiEndpoint({
    baseUrl: env.EVAL_LLM_BASE_URL ?? env.LLM_BASE_URL,
    apiKey: env.EVAL_LLM_API_KEY,
    fallbacks: [{ baseUrl: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY }],
    baseUrlLabel: "EVAL_LLM_BASE_URL / LLM_BASE_URL",
    apiKeyLabel: "EVAL_LLM_API_KEY",
  });
  return readPiConfig({
    ...env,
    LLM_BASE_URL: endpoint.baseUrl,
    LLM_API_KEY: endpoint.apiKey,
    LLM_MODEL: env.EVAL_LLM_MODEL ?? env.LLM_MODEL,
    LLM_TIMEOUT_MS: env.EVAL_LLM_TIMEOUT_MS ?? env.LLM_TIMEOUT_MS,
    LLM_MIN_INTERVAL_MS: env.EVAL_LLM_MIN_INTERVAL_MS ?? env.LLM_MIN_INTERVAL_MS,
    LLM_THINKING_LEVEL: env.EVAL_LLM_THINKING_LEVEL ?? env.LLM_THINKING_LEVEL,
  });
}

const sharedPiRuntime: PiRuntime = createPiRuntime();

export function getSharedPiRuntime(): PiRuntime {
  return sharedPiRuntime;
}

/** Thin adapter preserving `RoleRunner` over the domain-agnostic `PiRuntime`. */
export function createPiRunner(
  config: PiConfig,
  tools: AgentTool[] = [],
  runtime: PiRuntime = sharedPiRuntime,
): RoleRunner {
  return async ({ role, roleId, systemPrompt, input, signal, onToolAttempt }) => {
    const result = await runtime.execute({
      systemPrompt,
      input,
      profile: piConfigToExecutionProfile(config, roleId ?? role, {
        stopAfterToolReceipt: tools.length > 0,
      }),
      ...(tools.length > 0 ? { tools } : {}),
      signal,
      onToolAttempt,
    });
    return result.text;
  };
}

export interface PiSearchRunnerOptions {
  /** Maximum number of web_search tool calls per answer attempt (default 3). */
  maxSearchCalls?: number;
  /** Result count per web_search call (default 5). */
  searchCount?: number;
  searchContextSize?: CreateWebSearchToolOptions["searchContextSize"];
  /** Enable the generic web_search tool (default true when a runner is provided). */
  enableSearch?: boolean;
  /** Remove or project caller-owned metadata before serializing model input. */
  transformInput?: (request: RoleRequest) => Record<string, unknown>;
  /** Per-request tool round allowance; defaults to maxSearchCalls + 2. */
  maxToolRounds?: number | ((request: RoleRequest) => number);
  /** Tools are created inside the attempt lifecycle and share its effective deadline. */
  extraToolsFactory?: (ctx: {
    request: RoleRequest;
    signal: AbortSignal;
    recordStep: (step: Omit<ToolStep, "stepNo">) => void;
    recordCallStep: (toolCallId: string, step: ToolStep) => void;
  }) => AgentTool[];
  runtime?: PiRuntime;
}

/**
 * Thin adapter over `PiRuntime` for multi-step tool-enabled invocations.
 * Prefer composing tools via `RoleSpec.buildTools` in new workflows.
 */
export function createPiSearchRunner(
  config: PiConfig,
  webSearchRunner?: WebSearchRunner,
  options: PiSearchRunnerOptions = {},
): SearchAnswerRunner {
  const maxSearchCalls = Math.max(1, Math.floor(options.maxSearchCalls ?? 3));
  const runtime = options.runtime ?? sharedPiRuntime;

  return async (request): Promise<SearchAnswerResult> => {
    const cleanWireInput = options.transformInput?.(request) ?? request.input;
    const maxToolRounds = typeof options.maxToolRounds === "function"
      ? options.maxToolRounds(request)
      : options.maxToolRounds ?? (maxSearchCalls + 2);
    const enableSearch = options.enableSearch ?? Boolean(webSearchRunner);

    const toolsFactory: ToolsFactory = ({ signal, recordStep, recordCallStep }) => {
      const tools: AgentTool[] = [];
      if (enableSearch && webSearchRunner) {
        tools.push(
          createWebSearchAgentTool(webSearchRunner, {
            maxCalls: maxSearchCalls,
            count: options.searchCount,
            searchContextSize: options.searchContextSize,
            onCallStep: recordCallStep,
            signal,
          }),
        );
      }
      if (options.extraToolsFactory) {
        tools.push(...options.extraToolsFactory({ request, signal, recordStep, recordCallStep }));
      }
      return tools;
    };

    const result = await runtime.execute({
      systemPrompt: request.systemPrompt,
      input: cleanWireInput,
      profile: piConfigToExecutionProfile(config, request.roleId ?? request.role, {
        maxToolRounds,
        stopAfterToolReceipt: false,
      }),
      tools: toolsFactory,
      signal: request.signal,
      onToolAttempt: request.onToolAttempt,
    });

    return {
      answer: result.text,
      ...(result.reasoningText !== undefined ? { reasoningText: result.reasoningText } : {}),
      toolSteps: result.toolSteps,
      toolAttempts: result.toolAttempts,
    };
  };
}
