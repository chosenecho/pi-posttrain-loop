import { rejudge } from "../src/sft/production/recipe.js";
import { CotStore } from "../src/cot/store.js";
import { buildCotExportDataset } from "../src/cot/export.js";
import { seedWeimingziDpoDb } from "../scripts/weimingzi/seed-dpo-db.js";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recipe, ordinary, distinction } from "../src/sft/production/recipe.js";
import { openStore, job } from "../src/sft/production/store.js";
import { produce } from "../src/sft/production/workflow.js";
import {
  beginRequest,
  withUsage,
  type RequestUsage,
} from "../src/shared/usage.js";
import { observeCache } from "../src/shared/cache-observer.js";
import { report } from "../src/sft/production/meter.js";
import type { PiRequest, PiClient } from "../src/engine/index.js";

const materials = [job({ source: "a", text: "材料甲" })];
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sft-new-"));
  const path = join(dir, "work.sqlite");
  const handle = openStore(path);
  t.after(() => {
    try {
      handle.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    store: handle.store,
    materials,
    concurrency: 4,
    model: "synthetic",
    path,
  };
}
function fake(
  fn: (role: string, input: any, req: PiRequest) => unknown,
): PiClient {
  return {
    async execute(req) {
      const done = beginRequest(req.roleId, "mock", 0);
      try {
        const x = await fn(req.roleId.split(".")[1], req.input, req);
        done?.(200, { input: 5, output: 4, cacheRead: 5, cacheWrite: 0 }, true);
        return {
          text: typeof x === "string" ? x : JSON.stringify(x),
          durationMs: 1,
          toolSteps: [],
          toolAttempts: [],
        };
      } catch (e) {
        done?.(500);
        throw e;
      }
    },
  };
}
const pass = { decision: "pass", feedback: "准确" };
test("empty store: pass, revise, drop, failed; reusable prefix and no sibling answers", async (t) => {
  const opts = setup(t),
    r = await recipe(ordinary, 4);
  const inputs: any[] = [],
    judges: any[] = [];
  const client = fake((role, x) => {
    if (role === "question")
      return { questions: ["ok", "edit", "drop", "fail"] };
    if (role === "answer") {
      inputs.push(x);
      if (x.question === "fail") throw Error("service");
      return x.previousAnswer ? "fixed" : x.question + " answer";
    }
    judges.push(x);
    return {
      decision:
        x.answer === "edit answer"
          ? "revise"
          : x.question === "drop"
            ? "drop"
            : "pass",
      feedback: "fix",
    };
  });
  const result = await produce({ ...opts, client, recipe: r });
  const { samples, progress } = opts.store.snapshot(materials, r);
  assert.deepEqual(
    samples.map((s) => JSON.parse(s).messages[1].content),
    ["ok answer", "fixed"],
  );
  assert.equal(progress.drop, 1);
  assert.equal(progress.failed, 1);
  assert.equal(result.requests, 10);
  assert.equal(result.unknown, 1);
  assert.equal(inputs.filter((x) => x.feedback === "fix").length, 1);
  assert.ok(judges.every((x) => !x.feedback && !x.previousAnswer));
  assert.ok(inputs.every((x) => x.skills.length === 2 && !x.history.length));
  assert.equal(
    new Set(inputs.map((x) => JSON.stringify(x).split('"question":')[0])).size,
    1,
  );
  assert.equal(
    opts.store.db.prepare("SELECT count(*) n FROM calls").get()!.n,
    10,
  );
});
test("independent combinations; duplicate attribution; only dialogue changes; no extra model calls", async (t) => {
  const opts = setup(t),
    a = await recipe(ordinary),
    b = await recipe(distinction);
  const calls: string[] = [];
  const client = fake((role, x) => {
    calls.push(role);
    return role === "question"
      ? { questions: ["same", "same"] }
      : role === "answer"
        ? "text"
        : pass;
  });
  for (const r of [a, b, a, await recipe({ ...ordinary, answer: ["style"] })]) {
    await produce({ ...opts, client, recipe: r });
    assert.equal(opts.store.snapshot(materials, r).samples.length, 1);
  }
  assert.equal(calls.filter((x) => x === "question").length, 2);
  assert.equal(calls.length, 8);
  assert.equal(
    opts.store.db
      .prepare("SELECT count(distinct call_id) n FROM questions")
      .get()!.n,
    2,
  );
  assert.throws(() => openStore(opts.path), /locked/);
});
test("empty is completed, malformed is retryable", async (t) => {
  const opts = setup(t),
    a = await recipe(ordinary),
    b = await recipe(distinction);
  let n = 0;
  const client = fake(() => (++n === 2 ? "bad" : { questions: [] }));
  for (const r of [a, b, a, b]) await produce({ ...opts, client, recipe: r });
  assert.equal(n, 3);
  assert.equal(opts.store.snapshot(materials, b).progress.processed, 1);
});
test("two turns: cancellation during review resumes only unfinished calls", async (t) => {
  const opts = setup(t),
    r = await recipe(ordinary, 1, 2);
  const ctrl = new AbortController(),
    calls: string[] = [],
    history: any[] = [];
  const client = fake((role, x) => {
    calls.push(role);
    if (role === "question") return { questions: ["one"] };
    if (role === "answer") {
      history.push(x.history);
      return "A" + x.question;
    }
    if (role === "followup") return { question: "two" };
    if (!ctrl.signal.aborted) {
      ctrl.abort();
      throw Error("stop");
    }
    return pass;
  });
  await assert.rejects(
    produce({ ...opts, recipe: r, client, signal: ctrl.signal }),
  );
  await produce({ ...opts, recipe: r, client });
  assert.deepEqual(calls, [
    "question",
    "answer",
    "judge",
    "judge",
    "followup",
    "answer",
    "judge",
  ]);
  assert.deepEqual(
    history[1].map((m: any) => m.content),
    ["one", "Aone"],
  );
  assert.equal(
    JSON.parse(opts.store.snapshot(materials, r).samples[0]).messages.length,
    4,
  );
});
test("independent materials run concurrently; budget exhausted never exports", async (t) => {
  const opts = setup(t),
    r = await recipe(ordinary, 2, 1, 2);
  const ms = [...materials, job({ source: "b", text: "材料乙" })];
  let active = 0,
    peak = 0;
  const client = fake(async (role, x) => {
    peak = Math.max(peak, ++active);
    await new Promise((res) => setTimeout(res, 5));
    active--;
    if (role === "question") return { questions: ["a", "b"] };
    if (role === "answer") return x.material + x.question;
    return { decision: "revise", feedback: "重写" };
  });
  await produce({ ...opts, materials: ms, client, recipe: r });
  assert.ok(peak >= 2 && peak <= 4);
  const view = opts.store.snapshot(ms, r);
  assert.equal(view.progress.exhausted, 4);
  assert.equal(view.samples.length, 0);
});
test("cache presence from fragmented SSE, byte preservation and weighted token coverage", async () => {
  const rows: RequestUsage[] = [];
  for (const detail of [{ cached_tokens: 8 }, { cached_tokens: 0 }, {}]) {
    let known = false;
    const bytes =
      "data: " +
      JSON.stringify({ usage: { prompt_tokens_details: detail } }) +
      "\n\n";
    const resp = observeCache(
      new Response(
        new ReadableStream({
          start(c) {
            for (const part of [bytes.slice(0, 9), bytes.slice(9)])
              c.enqueue(new TextEncoder().encode(part));
            c.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
      () => (known = true),
    );
    assert.equal(await resp.text(), bytes);
    withUsage(
      (row) => rows.push({ ...row, request: rows.length + 1 }),
      () =>
        beginRequest("test", "mock", 0)?.(
          200,
          {
            input: 2,
            output: 1,
            cacheRead: detail.cached_tokens ?? 0,
            cacheWrite: 0,
          },
          known,
        ),
    );
  }
  const prices = {
    currency: "sim",
    input: 2,
    output: 3,
    cacheWrite: 5,
    cacheRead: 1,
  };
  const s = report(rows, 2, 500, prices);
  assert.equal(s.coverage, 2 / 3);
  assert.equal(s.hitRate, 8 / 12);
  assert.deepEqual([s.hits, s.zero, s.unknown], [1, 1, 1]);
  assert.equal(s.estimatedCost, null);
  assert.equal(
    report(rows.slice(0, 2), 2, 500, prices).costPerAccepted,
    11 / 1e6,
  );
});
test("batch audit is isolated by recipe, immutable reads and nested CLI metering", async (t) => {
  const opts = setup(t),
    r = await recipe(ordinary);
  const client = fake((role) =>
    role === "question" ? { questions: ["Q"] } : role === "answer" ? "A" : pass,
  );
  const outer: RequestUsage[] = [];
  await withUsage(
    (row) => outer.push(row),
    () => produce({ ...opts, recipe: r, client }),
  );
  assert.equal(outer.length, 3);
  assert.equal(
    opts.store.db.prepare("SELECT count(*) n FROM usage").get()!.n,
    3,
  );
  const reader = openStore(opts.path, true);
  try {
    const rows = reader.store.inspect(materials, r).map((s) => JSON.parse(s));
    assert.deepEqual(
      rows.map((r) => r.role),
      ["question", "answer", "judge"],
    );
    assert.equal(rows[1].skills.length, 2);
    assert.equal(
      reader.store.inspect(materials, await recipe(distinction)).length,
      0,
    );
    assert.throws(() => reader.store.save(materials[0]));
  } finally {
    reader.close();
  }
  await assert.rejects(recipe({ ...ordinary, answer: ["../bad"] }));
  const other = await recipe({
    ...ordinary,
    answer: ["medium/answer-style", "style"],
  });
  assert.equal(other.questions, r.questions);
  assert.notEqual(other.dialogue, r.dialogue);
  assert.notEqual((await recipe(ordinary, 3)).questions, r.questions);
});
test("CLI empty database, Pi SSE, reopen, inspect, clean export and no overwrite", async (t) => {
  const { createServer } = await import("node:http");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { writeFileSync, readFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "production-cli-"));
  const file = join(dir, "input.jsonl");
  writeFileSync(file, JSON.stringify(materials[0]));
  const replies = [
    JSON.stringify({ questions: ["Q"] }),
    "A",
    JSON.stringify(pass),
  ];
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    const content = replies[calls++];
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const chunk of [
      {
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content },
            finish_reason: null,
          },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 20,
          completion_tokens: 5,
          total_tokens: 25,
          ...(calls === 1
            ? {}
            : {
                prompt_tokens_details: { cached_tokens: calls === 2 ? 0 : 10 },
              }),
        },
      },
    ]) {
      res.write(
        "data: " +
          JSON.stringify({
            id: "chunk",
            object: "chat.completion.chunk",
            created: 1,
            model: "fixture",
            ...chunk,
          }) +
          "\n\n",
      );
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const invoke = async (action: string, ...args: string[]) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/cli/index.ts",
        "sft",
        "produce",
        action,
        "--input",
        file,
        "--db",
        join(dir, "test.sqlite"),
        ...args,
      ],
      {
        timeout: 30000,
        env: {
          ...process.env,
          PPL_METER: "0",
          LLM_API_KEY: "dummy",
          LLM_MODEL: "fixture",
          LLM_BASE_URL: "http://127.0.0.1:" + addr.port + "/v1",
          LLM_THINKING_LEVEL: "off",
        },
      },
    );
    return JSON.parse(stdout);
  };
  const { run } = await invoke("run");
  assert.deepEqual(
    [run.hits, run.zero, run.unknown, run.hitRate],
    [1, 1, 1, 0.25],
  );
  assert.equal((await invoke("status")).progress.pass, 1);
  assert.equal((await invoke("run")).run.requests, 0);
  const out = join(dir, "samples.jsonl"),
    audit = join(dir, "audit.jsonl");
  await invoke("inspect", "--out", audit);
  assert.equal(readFileSync(audit, "utf8").trim().split("\n").length, 3);
  await invoke("export", "--out", out);
  await assert.rejects(invoke("export", "--out", out), /EEXIST/);
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), {
    messages: [
      { role: "user", content: "Q" },
      { role: "assistant", content: "A" },
    ],
  });
  assert.equal(calls, 3);
});

test("rejudge allows one new answer and resumes its failed review without another answer", async t => {
  const opts = setup(t);
  const a = await recipe(ordinary, 1, 1, 1, "简明");
  const b = rejudge(await recipe({ ...ordinary, judge: ["grounding"] }, 1, 1, 1, "简明"), a);
  await produce({ ...opts, recipe: a, client: fake(role =>
    role === "question" ? { questions: ["Q"] } : role === "answer" ? "A" : pass) });
  const calls: string[] = [];
  const client = fake((role, x) => {
    calls.push(role);
    assert.equal(x.requirements, "简明");
    assert.deepEqual(x.skills.map((s: { name: string }) => s.name),
      role === "answer" ? ordinary.answer : ["grounding"]);
    if (role === "answer") {
      assert.equal(x.previousAnswer, "A");
      assert.equal(x.feedback, "fix");
      return "fixed";
    }
    if (x.answer === "A") return { decision: "revise", feedback: "fix" };
    assert.equal(x.answer, "fixed");
    if (calls.length === 3) throw Error("offline");
    return pass;
  });
  const run = () => produce({ ...opts, recipe: b, client });
  assert.equal((await run()).failed, 1);
  assert.equal((await run()).accepted, 1);
  assert.deepEqual(calls, ["judge", "answer", "judge", "judge"]);
  assert.match(opts.store.snapshot(materials, b).samples[0], /fixed/);
});

test("rejudge progress excludes dropped and unseen materials", async t => {
  const opts = setup(t);
  const a = await recipe(ordinary);
  const b = rejudge(a, a);
  const input = [...materials, job({ source: "b", text: "材料乙" }), job({ source: "c", text: "材料丙" })];
  await produce({ ...opts, materials: input.slice(0, 2), recipe: a, client: fake((role, x) => {
    if (role === "question") return { questions: ["Q"] };
    if (role === "answer") return "A";
    return x.material === "材料甲" ? pass : { decision: "drop", feedback: "bad" };
  }) });
  assert.deepEqual(opts.store.snapshot(input, b).progress, {
    materials: 1, processed: 1, unprocessed: 0, pending: 1,
    pass: 0, drop: 0, exhausted: 0, failed: 0, exportable: 0,
  });
  assert.equal(opts.store.snapshot(input, a).progress.unprocessed, 1);
});

test("inspect reports the recorded question Skill even when queried by alias", async t => {
  const opts = setup(t);
  const a = await recipe(ordinary);
  const alias = await recipe({ ...ordinary, question: ["production/ordinary"] });
  await produce({ ...opts, recipe: a, client: fake(() => ({ questions: [] })) });
  const [row] = opts.store.inspect(materials, alias);
  assert.deepEqual(JSON.parse(row).skills, [{ name: "ordinary", sha256: a.steps.question.skills[0].sha256 }]);
});

test("rejudge only replays judges, regenerate the changed suffix, count unique deliveries", async t => {
  const opts = setup(t);
  const a = await recipe(ordinary, 1, 2);
  const b = rejudge(await recipe({ ...ordinary, judge: ["grounding"] }, 1, 2), a);
  const c = rejudge(await recipe({ ...ordinary, judge: ["relevance"] }, 1, 2), a);
  assert.throws(() => rejudge({ ...a, turns: 1 }, a), /复审/);
  const calls: string[] = [];
  const client = fake((role, x) => {
    calls.push(role);
    if (role === "question") return { questions: ["Q"] };
    if (role === "answer") return x.feedback ? "fixed" : "A";
    if (role === "followup") return { question: x.history[1].content === "fixed" ? "new" : "old" };
    if (x.skills.length === 1 && x.skills[0].name === "relevance" && !x.history.length && x.answer === "A")
      return { decision: "revise", feedback: "fix" };
    return pass;
  });
  const run = (r: typeof a) => produce({ ...opts, recipe: r, client, concurrency: 1,
    materials: [...materials, job({ source: "b", text: "材料乙" })],
    rates: { currency: "fixture", input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } });
  const summary = await run(a);
  assert.deepEqual([summary.accepted, summary.delivered], [2, 1]);
  assert.equal(summary.costPerDelivered, summary.costPerAccepted * 2);
  calls.length = 0;
  await run(b);
  assert.deepEqual(calls, Array(4).fill("judge"));
  calls.length = 0;
  await run(c);
  assert.deepEqual(calls.slice(0, 6), ["judge", "answer", "judge", "followup", "answer", "judge"]);
  assert.match(opts.store.snapshot(materials, c).samples[0], /fixed.*new/);
  assert.match(opts.store.snapshot(materials, a).samples[0], /old/);
  assert.equal((await run(c)).requests, 0);
});

test("production -> CoT and DPO uses passed turns, keeps original history and dry-run read-only", async t => {
  const opts = setup(t);
  const r = await recipe(ordinary, 2, 2);
  await produce({ ...opts, recipe: r, client: fake((role, x) => {
    if (role === "question") return { questions: ["Q", "ditch"] };
    if (role === "answer") return x.question === "Q" ? "A" : "B";
    if (role === "followup") return { question: "Q2" };
    return x.question === "ditch" ? { decision: "drop", feedback: "bad" } : pass;
  }) });
  const source = opts.store.db;
  const schema = () => source.prepare("SELECT name FROM sqlite_master ORDER BY name").all();
  const before = schema();
  const seed = (dryRun: boolean) => seedWeimingziDpoDb({ mainDbPath: opts.path, dpoDbPath: opts.path+".dpo", dryRun });
  assert.equal(seed(true).totalCandidates, 2);
  assert.throws(() => seedWeimingziDpoDb({ mainDbPath: opts.path, runIds:[999], dryRun:true }), /run_id/);
  assert.deepEqual(schema(), before);
  assert.equal(seed(false).insertedPrompts, 2);
  assert.equal(seed(false).skippedExisting, 2);
  assert.deepEqual(schema(), before);
  const store = new CotStore(opts.path);
  try {
    const turns = store.queryCandidateTurns({ profile: "production" });
    assert.equal(turns.length, 2);
    assert.equal(turns[1].answer, "B");
    assert.deepEqual(turns[1].history.map(x => x.content), ["Q", "A"]);
    assert.ok(!JSON.stringify(turns).includes("材料甲"));
    const cotRunId = store.createCotRun({writerModel:"test",judgeModel:null,config:{combo:"A"},prompts:{},skills:[]});
    for (const turn of turns) {
      const trace = store.startTrace({ ...turn, cotRunId });
      store.completeTrace(trace, {status:"completed",decision:"pass",rewriteCount:0,reasoning:"why",checks:null,rawOutput:null});
    }
    store.finishCotRun(cotRunId, "completed");
    assert.equal(store.queryCandidateTurns({onlyMissing:true}).length, 0);
    assert.equal(store.queryCandidateTurns({onlyMissing:true,missingAgainstCombo:"A"}).length, 0);
    assert.equal(store.queryCandidateTurns({onlyMissing:true,missingAgainstCombo:"B"}).length, 2);
    const out = buildCotExportDataset(store, {cotRunId});
    assert.equal(out.train.length, 2);
    assert.ok(!JSON.stringify(out.train).includes("材料甲"));
  } finally {
    store.close();
  }
});
