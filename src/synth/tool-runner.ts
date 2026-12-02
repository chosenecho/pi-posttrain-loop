import type { PiRuntime } from "../engine/index.js";
import {
  getSharedPiRuntime,
  piConfigToExecutionProfile,
  type PiConfig,
  type PiSearchRunnerOptions,
} from "../shared/pi-runner.js";
import type {
  QuestionMode,
  QuestionTaskSpec,
  RoleRequest,
  RoleRunner,
  SearchAnswerRunner,
  SynthProfile,
} from "../shared/types.js";
import type { WebSearchRunner } from "../shared/web-search.js";
import {
  buildSynthAnswerTools,
  computeSynthAnswerMaxToolRounds,
  type SynthAnswerContext,
  type SynthAnswerToolDeps,
} from "./roles.js";

export interface SynthToolRunnerOptions extends Omit<PiSearchRunnerOptions, "transformInput" | "maxToolRounds"> {
  profile?: SynthProfile;
  maxTodoCalls?: number;
  maxClarifyCalls?: number;
  simulatorRunner?: RoleRunner;
  runtime?: PiRuntime;
}

/**
 * Synth tool-enabled answer runner backed directly by `PiRuntime` + `buildSynthAnswerTools`.
 * Cleanly strips any legacy `_questionMode`/`_taskSpec` fields if passed through `RoleRequest`.
 */
export function createSynthToolRunner(
  config: PiConfig,
  webSearchRunner?: WebSearchRunner,
  options: SynthToolRunnerOptions = {},
): SearchAnswerRunner {
  const runtime = options.runtime ?? getSharedPiRuntime();

  return async (request: RoleRequest) => {
    const { _questionMode, _taskSpec, ...wireInput } = request.input;
    const questionMode = typeof _questionMode === "string" ? (_questionMode as QuestionMode) : undefined;
    const taskSpec = _taskSpec && typeof _taskSpec === "object" ? (_taskSpec as QuestionTaskSpec) : undefined;

    const ctx: SynthAnswerContext = {
      material: typeof wireInput.material === "string" ? wireInput.material : "",
      history: Array.isArray(wireInput.history) ? wireInput.history : [],
      question: typeof wireInput.question === "string" ? wireInput.question : "",
      questionMode,
      taskSpec,
    };

    const deps: SynthAnswerToolDeps = {
      profile: options.profile,
      webSearchRunner,
      enableSearch: options.enableSearch,
      maxSearchCalls: options.maxSearchCalls,
      searchCount: options.searchCount,
      searchContextSize: options.searchContextSize,
      maxTodoCalls: options.maxTodoCalls,
      maxClarifyCalls: options.maxClarifyCalls,
      simulatorRunner: options.simulatorRunner,
      ...(options.extraToolsFactory
        ? {
            extraTools: (_c, hooks) => options.extraToolsFactory!({
              request,
              signal: hooks.signal,
              recordStep: hooks.recordStep,
              recordCallStep: hooks.recordCallStep,
            }),
          }
        : {}),
    };

    const maxToolRounds = computeSynthAnswerMaxToolRounds(ctx, deps);
    const result = await runtime.execute({
      systemPrompt: request.systemPrompt,
      input: wireInput,
      profile: piConfigToExecutionProfile(config, "synth.answer", {
        maxToolRounds,
        stopAfterToolReceipt: false,
      }),
      tools: (hooks) => buildSynthAnswerTools(ctx, deps, hooks),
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
