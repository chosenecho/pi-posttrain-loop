import { join } from "node:path";
import { DEFAULT_EVAL_PROMPTS_DIR } from "../shared/paths.js";
import { defineRole, type RoleSpec } from "../shared/prompt-loader.js";
import { nonEmpty } from "../shared/schema.js";

export interface EvalPassThroughContext {
  readonly input: Record<string, unknown>;
}

function orderPrefixCacheKeys(input: Record<string, unknown>): Record<string, unknown> {
  const ordered: Record<string, unknown> = {};
  for (const key of ["skill", "skills", "material"] as const) {
    if (key in input && input[key] !== undefined) {
      ordered[key] = input[key];
    }
  }
  for (const [key, value] of Object.entries(input)) {
    if (!(key in ordered)) {
      ordered[key] = value;
    }
  }
  return ordered;
}

function makeEvalRole(options: {
  id: string;
  promptFile: string;
  label: string;
}): RoleSpec<EvalPassThroughContext, string> {
  return defineRole<EvalPassThroughContext, string>({
    id: options.id,
    prompt: { kind: "file", path: join(DEFAULT_EVAL_PROMPTS_DIR, options.promptFile), label: options.label },
    toPayload: (ctx) => orderPrefixCacheKeys(ctx.input),
    parse: (raw) => nonEmpty(raw, options.label),
  });
}

export const evalProbeWriterRole = makeEvalRole({
  id: "eval.probe_writer",
  promptFile: "probe-writer.md",
  label: "probe-writer 系统提示词",
});

export const evalProbeCriticRole = makeEvalRole({
  id: "eval.probe_critic",
  promptFile: "probe-critic.md",
  label: "probe-critic 系统提示词",
});

export const evalReferenceRole = makeEvalRole({
  id: "eval.reference",
  promptFile: "reference.md",
  label: "reference 系统提示词",
});

export const evalVerifierRole = makeEvalRole({
  id: "eval.verifier",
  promptFile: "verifier.md",
  label: "verifier 系统提示词",
});

export const evalAdversaryRole = makeEvalRole({
  id: "eval.adversary",
  promptFile: "adversary.md",
  label: "adversary 系统提示词",
});

export const evalBareAnswerRole = makeEvalRole({
  id: "eval.bare_answer",
  promptFile: "bare-answer.md",
  label: "bare-answer 系统提示词",
});

export const evalGraderRole = makeEvalRole({
  id: "eval.eval_grader",
  promptFile: "grader.md",
  label: "grader 系统提示词",
});
