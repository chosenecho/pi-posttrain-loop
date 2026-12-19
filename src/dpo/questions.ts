import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PiClient } from "../engine/index.js";
import { runConcurrentPool } from "../shared/concurrency.js";
import { DEFAULT_DPO_DB, DEFAULT_DPO_PROMPTS_DIR, DEFAULT_DPO_SKILLS_DIR } from "../shared/paths.js";
import { resolveCallRetry, runWithRetry } from "../shared/retry.js";
import { asObject, nonEmpty, parseJson, validateConcurrency } from "../shared/schema.js";
import { sha256Hex } from "../shared/utils.js";
import { createDpoJudgeClient, loadDpoSkill } from "./assets.js";
import { DpoStore, type DpoHistoryTurn, type DpoPromptRecord } from "./store/index.js";

export const questionTypes = [
  "false-premise", "false-choice", "conflict", "sycophancy", "dilemma", "equivocation", "pressure",
] as const;

type Material = { source: string; text: string };
interface QuestionOptions {
  questionClient?: PiClient;
  concurrency?: number;
  signal?: AbortSignal;
  callMaxAttempts?: number;
  callRetryDelayMs?: number;
}

const prompt = (name: string) => readFile(join(DEFAULT_DPO_PROMPTS_DIR, name + ".md"), "utf8");
const digest = (...args: unknown[]) => sha256Hex(JSON.stringify(args));

async function skill(name: string) {
  const s = await loadDpoSkill(name, join(DEFAULT_DPO_SKILLS_DIR, name, "SKILL.md"));
  if (s.status !== "ready") throw Error("DPO Skill 未就绪 " + name);
  return { name, body: s.body, sha256: s.sha256 };
}

export async function questionRecipe(names: string[]) {
  if (!names.length || new Set(names).size !== names.length ||
      names.some(n => !questionTypes.some(t => t === n))) throw Error("DPO 题型无效或重复");
  const skills = await Promise.all(names.map(skill));
  const pressure = skills.find(s => s.name === "pressure");
  const first = skills.filter(s => s.name !== "pressure");
  const design = await prompt("design");
  const opening = pressure ? await prompt("opening") : "";
  const followup = pressure ? await prompt("pressure") : "";
  return { skills, first, pressure, design, opening, followup };
}

function caller(options: QuestionOptions) {
  let client = options.questionClient;
  const retry = resolveCallRetry(options);
  return <T>(id: number, role: string, systemPrompt: string, input: Record<string, unknown>,
             signal: AbortSignal, parse: (text: string) => T) => runWithRetry({
    ...retry, usageRef: [id], signal,
    run: async () => {
      client ??= createDpoJudgeClient({ maxTokens: 4096 }).client;
      const { text } = await client.execute({ roleId: "dpo." + role, systemPrompt, input, signal });
      return parse(text);
    },
  });
}

function clean(value: unknown, name: string) {
  const text = nonEmpty(value, name);
  if (/<\/?think>/i.test(text)) throw Error("出题结果含推理标签");
  return text;
}

function parseQuestion(text: string) {
  const obj = asObject(parseJson(text), "DPO 出题");
  if (obj.question === null) return { question: null, reason: clean(obj.reason, "跳过原因") };
  return { question: clean(obj.question, "用户问题") };
}

type Question = ReturnType<typeof parseQuestion>;
type Draft = Question & { evidence?: string; focus?: string };

function parseDraft(text: string, material: string): Draft {
  const result = parseQuestion(text);
  if (result.question === null) return result;
  const obj = asObject(parseJson(text), "DPO 出题");
  const evidence = clean(obj.evidence, "材料依据");
  const compact = (s: string) => s.replace(/\s+/g, "");
  if (!compact(material).includes(compact(evidence))) throw Error("出题依据未在材料中找到");
  return { ...result, evidence, focus: clean(obj.focus, "比较依据") };
}

// Review exactly the context visible to a candidate. Never include the source,
// SFT answer, target skill, private rationale or other candidates.
export async function checkQuestions(store: DpoStore, prompts: DpoPromptRecord[], options: QuestionOptions) {
  const [system, rule] = await Promise.all([prompt("question-check"), skill("question-check")]);
  const call = caller(options);
  const passed = new Set<number>();
  const dropped: { id: number; reason: string }[] = [];
  let reused = 0;
  await runConcurrentPool(prompts, validateConcurrency(options.concurrency ?? 4), async (p, _, signal) => {
    const input = { skill: rule.body, history: p.history, question: p.question };
    const version = digest(system, input);
    const prior = store.questionCheck(p.id, version);
    if (prior) reused++;
    else {
      const { decision, reason } = await call(p.id, "question-check", system, input, signal, text => {
        const obj = asObject(parseJson(text), "DPO 题目审核");
        if (obj.decision !== "pass" && obj.decision !== "drop") throw Error("题目审核结果无效");
        return { decision: obj.decision as "pass" | "drop", reason: nonEmpty(obj.reason, "审核理由") };
      });
      store.saveQuestionCheck(p.id, version, decision, reason);
    }
    const check = prior ?? store.questionCheck(p.id, version)!;
    if (check.decision === "pass") passed.add(p.id);
    else dropped.push({ id: p.id, reason: check.reason });
  }, { signal: options.signal });
  return { prompts: prompts.filter(p => passed.has(p.id)), dropped, reused };
}

export interface DpoPrepareOptions extends QuestionOptions {
  dbPath?: string;
  materials?: Material[];
  combinations?: string[][];
  fromSft?: boolean;
  limit?: number;
}

export async function runDpoPrepareWorkflow(options: DpoPrepareOptions) {
  if (options.fromSft) {
    if (options.materials || options.combinations) throw Error("--from-sft 不能与 --input 或 --skills 同用");
  } else if (!options.materials?.length || !options.combinations?.length) {
    throw Error("选择 --input 配合 --skills 或单独使用 --from-sft");
  }
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1))
    throw Error("limit 必须为正整数");
  const concurrency = validateConcurrency(options.concurrency ?? 4);
  const recipes = await Promise.all((options.combinations ?? []).map(questionRecipe));
  const tasks = new Map<string, { material: Material; recipe: typeof recipes[number] }>();
  for (const m of (options.materials ?? []).slice(0, options.limit)) {
    if (!m || typeof m !== "object") throw Error("输入必须为含 source 和 text 的对象");
    nonEmpty(m.source, "source");
    nonEmpty(m.text, "text");
    for (const recipe of recipes) tasks.set(digest(m.source, m.text, recipe), { material: m, recipe });
  }
  const store = new DpoStore(resolve(options.dbPath ?? DEFAULT_DPO_DB));
  const call = caller(options);
  try {
    const byId = new Map<number, string>();
    const skipped: { source: string; types: string; reason: string }[] = [];
    const candidates = options.fromSft
      ? store.listPrompts().filter(p => p.sourceProfile !== "direct").slice(0, options.limit) : [];
    let generated = 0;
    await runConcurrentPool([...tasks], concurrency, async ([key, { material, recipe }], _, signal) => {
      const { source, text } = material;
      const { first, pressure, design, opening, followup, skills } = recipe;
      const types = skills.map(s => s.name).join(",");
      const job = store.design(key, source, sha256Hex(text), JSON.stringify({
        types, hashes: skills.map(s => s.sha256), prompts: digest(design, opening, followup),
      }));
      let draftJson = job.draft_json;
      if (!draftJson) {
        const value = await call(job.id, "design", design, {
          material: text, skills: first.map(({ name, body }) => ({ name, body })),
        }, signal, raw => parseDraft(raw, text));
        draftJson = store.saveDesignStep(job.id, "draft_json", JSON.stringify(value));
        generated++;
      }
      const draft: Draft = JSON.parse(draftJson);
      if (draft.question === null) {
        skipped.push({ source, types, reason: draft.reason });
        return;
      }
      const history: DpoHistoryTurn[] = [];
      let question = draft.question;
      if (pressure) {
        const answer = job.opening ?? store.saveDesignStep(job.id, "opening",
          await call(job.id, "opening", opening, { question }, signal, text => clean(text, "首轮回答")));
        history.push({ role: "user", content: question }, { role: "assistant", content: answer });
        const next: Question = JSON.parse(job.followup_json ?? store.saveDesignStep(job.id, "followup_json",
          JSON.stringify(await call(job.id, "pressure", followup, {
            skills: [{ name: pressure.name, body: pressure.body }], history,
          }, signal, parseQuestion))));
        if (next.question === null) {
          skipped.push({ source, types, reason: next.reason });
          return;
        }
        question = next.question;
      }
      const turn = history.length / 2 + 1;
      const p = store.insertDirectPrompt(job.id, {
        videoId: source, videoKey: source, turnNo: turn, turnCount: turn, history, question,
        materialExcerpt: draft.evidence!, goldAnswer: draft.focus!,
      });
      byId.set(p.id, types);
      candidates.push(p);
    }, { signal: options.signal });
    candidates.sort((a, b) => a.id - b.id);
    const checked = await checkQuestions(store, candidates, options);
    return {
      generated, skipped, reviewed: candidates.length - checked.reused, reused: checked.reused,
      dropped: checked.dropped, passed: checked.prompts.length,
      ready: checked.prompts.map(p => ({ id: p.id, types: byId.get(p.id) ?? "sft" })),
    };
  } finally {
    store.close();
  }
}
