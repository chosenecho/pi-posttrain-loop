import type { PiClient } from "../../engine/index.js";
import {
  createWarmupGate,
  interleaveByKey,
  runConcurrentPool,
} from "../../shared/concurrency.js";
import { withBatchUsage, type RequestUsage } from "../../shared/usage.js";
import { id, roles, type Role, type Recipe } from "./recipe.js";
import type { Store, Job, Message } from "./store.js";
import { report, type Rates } from "./meter.js";

function text(value: unknown) {
  if (typeof value !== "string" || !value.trim() || /<\/?think>/i.test(value))
    throw Error("invalid_text");
  return value.trim();
}
function object(raw: string) {
  const o = JSON.parse(
    raw
      .trim()
      .replace(/^\x60{3}(json)?\s*/i, "")
      .replace(/\x60{3}$/, ""),
  );
  if (!o || typeof o !== "object" || Array.isArray(o))
    throw Error("invalid_json");
  return o;
}
function review(raw: string) {
  const { decision, feedback } = object(raw);
  if (!["pass", "revise", "drop"].includes(decision))
    throw Error("invalid_decision");
  return { decision: String(decision), feedback: text(feedback) };
}
class StepFailure extends Error {}
export interface Production {
  store: Store;
  materials: Job[];
  recipe: Recipe;
  client: PiClient;
  model: string;
  concurrency: number;
  signal?: AbortSignal;
  rates?: Rates;
}
export async function produce({
  store,
  materials,
  recipe: r,
  client,
  model,
  concurrency,
  signal,
  rates,
}: Production) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw Error("invalid concurrency");
  const start = performance.now(),
    batch = store.start(r, model);
  const rows: RequestUsage[] = [];
  const existing = store.passedDigests(materials, r);
  let delivered = 0;
  let usageWriteFailed = false;
  const log = store.db.prepare("INSERT INTO usage VALUES(?,?)");
  const gate = createWarmupGate();
  let accepted = 0,
    failed = 0;
  const record = store.db.prepare(
    "INSERT INTO calls(batch,source_key,role,step,context,output,error) VALUES(?,?,?,?,?,?,?)",
  );

  // Each successful step is a durable checkpoint, including a valid empty question list.
  async function call<T>(
    m: Job,
    role: Role,
    key: string,
    context: Record<string, unknown>,
    parse: (raw: string) => T,
    abort: AbortSignal,
  ) {
    const saved = store.lookup(key);
    if (saved)
      return { value: parse(String(saved.output)), callId: Number(saved.id) };
    const step = r.steps[role];
    const input = {
      skills: step.skills.map(({ name, body }) => ({ name, body })),
      ...(role === "question"
        ? { limit: r.limit }
        : { requirements: r.requirements }),
      material: m.text,
      ...context,
    };
    const args = [batch, m.key, role, key, JSON.stringify(context)];
    let raw: string | null = null,
      value: T;
    try {
      raw = (
        await gate.run(
          m.key + ":" + role,
          concurrency > 1,
          () =>
            client.execute({
              roleId: "production." + role,
              systemPrompt: step.prompt,
              input,
              signal: abort,
              maxContinuations: 0,
            }),
          abort,
        )
      ).text;
      value = parse(raw);
    } catch (e) {
      record.run(
        ...args,
        raw,
        abort.aborted
          ? "cancelled"
          : raw === null
            ? "request_failed"
            : "invalid_response",
      );
      abort.throwIfAborted();
      failed++;
      throw new StepFailure();
    }
    const callId = Number(record.run(...args, raw, null).lastInsertRowid);
    return { value, callId };
  }

  async function questions(m: Job, abort: AbortSignal) {
    store.save(m);
    try {
      const result = await call(
        m,
        "question",
        id(m.key, r.questions),
        {},
        (raw) => {
          const qs = object(raw).questions;
          if (!Array.isArray(qs) || qs.length > r.limit)
            throw Error("invalid_questions");
          return [...new Set(qs.map(text))];
        },
        abort,
      );
      for (const q of result.value)
        store.db
          .prepare("INSERT OR IGNORE INTO questions VALUES(?,?,?,?)")
          .run(m.key, r.questions, q, result.callId);
    } catch (e) {
      if (!(e instanceof StepFailure)) throw e;
    }
  }

  async function dialogue(m: Job, first: string, abort: AbortSignal) {
    const previous = store.result(m, r, first);
    if (previous && previous.state !== "failed") return;
    let prior: Message[] | undefined;
    if (r.rejudgePlan) {
      const source = store.result(m, { ...r, dialogue: r.rejudgePlan }, first);
      if (source?.state !== "pass") throw Error("复审来源未通过");
      prior = JSON.parse(String(source.messages));
    }
    const history: Message[] = [];
    const finish = (state: string) =>
      store.outcome(m, r, first, state, history, batch);
    let question = first;
    const key = (role: Role, turn: number, attempt = 0) =>
      id(m.key, r.questions, first, r.dialogue, role, turn, attempt);
    try {
      for (let turn = 0; turn < r.turns; turn++) {
        let revision = {};
        // Keep checkpoint 0 for the reused answer's review and 1 for its first rewrite.
        const lastAttempt = prior ? r.attempts : r.attempts - 1;
        for (let attempt = 0; attempt <= lastAttempt; attempt++) {
          const base = { history: [...history], question };
          const answer = prior ? prior[turn * 2 + 1].content : (await call(
            m,
            "answer",
            key("answer", turn, attempt),
            { ...base, ...revision },
            text,
            abort,
          )).value;
          const { value: verdict } = await call(
            m,
            "judge",
            key("judge", turn, attempt),
            { ...base, answer },
            review,
            abort,
          );
          if (verdict.decision === "drop") return finish("drop");
          if (verdict.decision === "pass") {
            history.push(
              { role: "user", content: question },
              { role: "assistant", content: answer },
            );
            break;
          }
          if (attempt === lastAttempt) return finish("exhausted");
          prior = undefined; // The edited answer changes the context of all later turns.
          revision = { previousAnswer: answer, feedback: verdict.feedback };
        }
        if (turn + 1 === r.turns) break;
        if (prior) {
          const followup = prior[(turn + 1) * 2];
          if (!followup) break;
          question = followup.content;
          continue;
        }
        const next = await call(
          m,
          "followup",
          key("followup", turn),
          { history: [...history] },
          (raw) => {
            const q = object(raw).question;
            return q === null ? null : text(q);
          },
          abort,
        );
        if (!next.value) break;
        question = next.value;
      }
      finish("pass");
      accepted++;
      const digest = id(JSON.stringify(history));
      if (!existing.has(digest)) {
        existing.add(digest);
        delivered++;
      }
    } catch (e) {
      if (!(e instanceof StepFailure)) throw e;
      finish("failed");
    }
  }
  let interrupted = true;
  try {
    await withBatchUsage(
      (event) => {
        rows.push(event);
        try {
          log.run(batch, JSON.stringify(event));
        } catch {
          // Never retry a billable call because its usage ledger was locked.
          usageWriteFailed = true;
        }
      },
      async () => {
        if (!r.rejudgePlan) {
          await runConcurrentPool(materials, concurrency, (m, _, s) => questions(m, s), { signal });
        }
        // Keep shared prefixes near each other, but warm several materials in parallel.
        const ordered: Array<{ m: Job; q: string }> = [];
        for (let i = 0; i < materials.length; i += concurrency) {
          const tasks = materials.slice(i, i + concurrency).flatMap((m) =>
            store.list(m, r).map((q) => ({ m, q })),
          );
          const group = interleaveByKey(tasks, (t) => t.m.key, { weightOf: t => t.m.text.length });
          for (const task of group) ordered.push(task);
        }
        await runConcurrentPool(
          ordered,
          concurrency,
          ({ m, q }, _, s) => dialogue(m, q, s),
          { signal },
        );
      },
    );
    interrupted = false;
  } finally {
    const elapsed = performance.now() - start;
    const totals = report(rows, accepted, elapsed, rates, delivered);
    const summary = {
      batch,
      interrupted,
      usageWriteFailed,
      failed,
      ...totals,
      byRole: Object.fromEntries(
        roles.map((role) => [
          role,
          report(
            rows.filter((row) => row.role === "production." + role),
            0,
            elapsed,
            rates,
          ),
        ]),
      ),
    };
    store.db
      .prepare("UPDATE batches SET summary=? WHERE id=?")
      .run(JSON.stringify(summary), batch);
  }
  return JSON.parse(
    String(
      store.db.prepare("SELECT summary FROM batches WHERE id=?").get(batch)!
        .summary,
    ),
  );
}
