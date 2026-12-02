import { join } from "node:path";
import { assembleRole, type CompiledRole, type RoleSpec } from "../engine/index.js";
import { DEFAULT_EVAL_PROMPTS_DIR, DEFAULT_EVAL_SKILLS_DIR, DEFAULT_SKILLS_DIR } from "../shared/paths.js";
import { nonEmpty } from "../shared/schema.js";
import type { EvalRole } from "../shared/types.js";

const DEFAULT_ANSWER_STYLE = join(DEFAULT_SKILLS_DIR, "answer-style/SKILL.md");

export interface EvalPassThroughContext {
  readonly input: Record<string, unknown>;
}

function makeEvalRole(options: {
  id: string;
  evalRole: EvalRole;
  promptFile: string;
  label: string;
  skillSlots?: RoleSpec<EvalPassThroughContext, string>["skillSlots"];
}): RoleSpec<EvalPassThroughContext, string> {
  return {
    id: options.id,
    prompt: { kind: "file", path: join(DEFAULT_EVAL_PROMPTS_DIR, options.promptFile), label: options.label },
    ...(options.skillSlots ? { skillSlots: options.skillSlots } : {}),
    buildInput: (ctx) => ctx.input,
    parseOutput: (raw) => nonEmpty(raw, options.label),
  };
}

export const evalProbeWriterRole = makeEvalRole({
  id: "eval.probe_writer",
  evalRole: "probe_writer",
  promptFile: "probe-writer.md",
  label: "probe-writer 系统提示词",
  skillSlots: [{ name: "probe-design", xmlTag: "probe-design", required: true, policy: "eval-only" }],
});

export const evalProbeCriticRole = makeEvalRole({
  id: "eval.probe_critic",
  evalRole: "probe_critic",
  promptFile: "probe-critic.md",
  label: "probe-critic 系统提示词",
  skillSlots: [{ name: "probe-critic", xmlTag: "probe-critic", required: true, policy: "eval-only" }],
});

export const evalReferenceRole = makeEvalRole({
  id: "eval.reference",
  evalRole: "reference",
  promptFile: "reference.md",
  label: "reference 系统提示词",
  skillSlots: [
    { name: "answer-style", xmlTag: "answer-style", required: true, policy: "eval-only" },
    { name: "probe-answer", xmlTag: "probe-answer", required: true, policy: "eval-only" },
  ],
});

export const evalVerifierRole = makeEvalRole({
  id: "eval.verifier",
  evalRole: "verifier",
  promptFile: "verifier.md",
  label: "verifier 系统提示词",
  skillSlots: [{ name: "reference-verifier", xmlTag: "reference-verifier", required: true, policy: "eval-only" }],
});

export const evalAdversaryRole = makeEvalRole({
  id: "eval.adversary",
  evalRole: "adversary",
  promptFile: "adversary.md",
  label: "adversary 系统提示词",
  skillSlots: [{ name: "adversary-tactics", xmlTag: "adversary-tactics", required: true, policy: "eval-only" }],
});

export const evalBareAnswerRole = makeEvalRole({
  id: "eval.bare_answer",
  evalRole: "bare_answer",
  promptFile: "bare-answer.md",
  label: "bare-answer 系统提示词",
});

export const evalGraderRole = makeEvalRole({
  id: "eval.eval_grader",
  evalRole: "eval_grader",
  promptFile: "grader.md",
  label: "grader 系统提示词",
  skillSlots: [{ name: "eval-grader", xmlTag: "eval-grader", required: true, policy: "eval-only" }],
});

export interface CompiledEvalBuildRoles {
  readonly probeWriter: CompiledRole<EvalPassThroughContext, string>;
  readonly probeCritic: CompiledRole<EvalPassThroughContext, string>;
  readonly reference: CompiledRole<EvalPassThroughContext, string>;
  readonly verifier: CompiledRole<EvalPassThroughContext, string>;
  readonly adversary: CompiledRole<EvalPassThroughContext, string>;
}

export async function assembleEvalBuildRoles(options: {
  promptsDir?: string;
  skillsDir?: string;
  answerStylePath?: string;
} = {}): Promise<CompiledEvalBuildRoles> {
  const promptsDir = options.promptsDir ?? DEFAULT_EVAL_PROMPTS_DIR;
  const skillsDir = options.skillsDir ?? DEFAULT_EVAL_SKILLS_DIR;
  const answerStylePath = options.answerStylePath ?? DEFAULT_ANSWER_STYLE;

  const [probeWriter, probeCritic, reference, verifier, adversary] = await Promise.all([
    assembleRole(evalProbeWriterRole, {
      promptOverride: { kind: "file", path: join(promptsDir, "probe-writer.md"), label: "probe-writer 系统提示词" },
      skills: [{ slot: "probe-design", path: join(skillsDir, "probe-design", "SKILL.md") }],
    }),
    assembleRole(evalProbeCriticRole, {
      promptOverride: { kind: "file", path: join(promptsDir, "probe-critic.md"), label: "probe-critic 系统提示词" },
      skills: [{ slot: "probe-critic", path: join(skillsDir, "probe-critic", "SKILL.md") }],
    }),
    assembleRole(evalReferenceRole, {
      promptOverride: { kind: "file", path: join(promptsDir, "reference.md"), label: "reference 系统提示词" },
      skills: [
        { slot: "answer-style", path: answerStylePath },
        { slot: "probe-answer", path: join(skillsDir, "probe-answer", "SKILL.md") },
      ],
    }),
    assembleRole(evalVerifierRole, {
      promptOverride: { kind: "file", path: join(promptsDir, "verifier.md"), label: "verifier 系统提示词" },
      skills: [{ slot: "reference-verifier", path: join(skillsDir, "reference-verifier", "SKILL.md") }],
    }),
    assembleRole(evalAdversaryRole, {
      promptOverride: { kind: "file", path: join(promptsDir, "adversary.md"), label: "adversary 系统提示词" },
      skills: [{ slot: "adversary-tactics", path: join(skillsDir, "adversary-tactics", "SKILL.md") }],
    }),
  ]);
  return { probeWriter, probeCritic, reference, verifier, adversary };
}

export interface CompiledCalibrationRoles {
  readonly bareAnswer: CompiledRole<EvalPassThroughContext, string>;
  readonly evalGrader: CompiledRole<EvalPassThroughContext, string>;
}

export async function assembleCalibrationRoles(options: {
  promptsDir?: string;
  skillsDir?: string;
} = {}): Promise<CompiledCalibrationRoles> {
  const promptsDir = options.promptsDir ?? DEFAULT_EVAL_PROMPTS_DIR;
  const skillsDir = options.skillsDir ?? DEFAULT_EVAL_SKILLS_DIR;

  const [bareAnswer, evalGrader] = await Promise.all([
    assembleRole(evalBareAnswerRole, {
      promptOverride: { kind: "file", path: join(promptsDir, "bare-answer.md"), label: "bare-answer 系统提示词" },
    }),
    assembleRole(evalGraderRole, {
      promptOverride: { kind: "file", path: join(promptsDir, "grader.md"), label: "grader 系统提示词" },
      skills: [{ slot: "eval-grader", path: join(skillsDir, "eval-grader", "SKILL.md") }],
    }),
  ]);
  return { bareAnswer, evalGrader };
}
