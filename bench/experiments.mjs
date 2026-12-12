import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { backup, DatabaseSync } from "node:sqlite";
import { beginRequest, withUsage, usageSummary } from "../src/shared/usage.ts";
import { replay, seed } from "./fixture.mjs";
import * as current from "../src/sft/workflows.ts";

// Count JS-bound rows in a separate untimed trial. Never persist SQL parameters or rows.
async function trace(run) {
  const prepare = DatabaseSync.prototype.prepare;
  const statements = [];
  DatabaseSync.prototype.prepare = function (sql) {
    const stmt = prepare.call(this, sql);
    if (!/^\s*(SELECT|WITH)/i.test(sql)) return stmt;
    for (const method of ["all", "get"]) {
      const query = stmt[method];
      stmt[method] = (...args) => {
        const result = query.apply(stmt, args);
        const rows = method === "all" ? result : result ? [result] : [];
        const contentBytes = rows.reduce((s, r) => s + Buffer.byteLength(r.content ?? ""), 0);
        const plan = prepare
          .call(this, "EXPLAIN QUERY PLAN " + sql)
          .all(...args)
          .map((row) => row.detail);
        statements.push({ rows: rows.length, contentBytes, plan });
        return result;
      };
    }
    return stmt;
  };
  try {
    await run();
    const sum = (field) => statements.reduce((s, r) => s + r[field], 0);
    return { queries: statements.length, rows: sum("rows"), contentBytes: sum("contentBytes"), statements };
  } finally {
    DatabaseSync.prototype.prepare = prepare;
  }
}

const out = "output/bench";
mkdirSync(out, { recursive: true });
const save = (name, data) => writeFileSync(join(out, name + ".json"), JSON.stringify(data, null, 2));
const dir = mkdtempSync(join(tmpdir(), "ppl-experiment-"));
try {
  const dbPath = join(dir, "status.db");
  seed(dbPath, 1000, 64, 50);
  const baseline = await import("../output/bench/baseline/src/sft/workflows.ts");
  const sql = {};
  for (const [name, impl] of Object.entries({ baseline, current })) {
    sql[name] = await trace(() => impl.getSftStatus({ dbPath }));
    const { statements, ...stats } = sql[name];
    console.log(name, stats);
  }
  assert.ok(sql.baseline.contentBytes > 0);
  assert.equal(sql.current.contentBytes, 0);

  // Use the pre-refactor reader and a consistent SQLite backup, including live WAL pages.
  const savedPath = join(dir, "saved.db");
  const live = new DatabaseSync(dbPath);
  try {
    live.exec("PRAGMA journal_mode=WAL; ALTER TABLE runs DROP COLUMN owner_token");
    await backup(live, savedPath);
  } finally {
    live.close();
  }
  const { DataMakerStore } = await import("../src/sft/store/index.ts");
  const oldStatus = await baseline.getSftStatus({ dbPath: savedPath });
  const upgraded = new DataMakerStore(dbPath);
  try {
    assert.ok(upgraded.checkIntegrity().ok);
    upgraded.upsertMaterial({ videoId: "new", content: "preserve for reconciliation" });
  } finally {
    upgraded.close();
  }
  assert.equal((await current.getSftStatus({ dbPath })).totalMaterials, oldStatus.totalMaterials + 1);
  assert.deepEqual(await baseline.getSftStatus({ dbPath: savedPath }), oldStatus);
  const saved = new DatabaseSync(savedPath, { readOnly: true });
  try {
    assert.equal(saved.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(saved.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    saved.close();
  }
  console.log("Snapshot reader, live backup, migration and switchback passed");

  const rows = [];
  const fixture = await withUsage(
    (row) => rows.push(row),
    () => replay(dir, "meter", current, true),
  );
  assert.equal(rows.length, fixture.count);
  assert.ok(rows.every((r) => r.ref && r.ref.length >= 2));
  const rates = {
    version: "fixture-v1",
    currency: "SIM",
    perMillion: {
      [rows[0].modelHash]: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2 },
    },
  };
  save("rates", rates);
  writeFileSync(join(out, "fixture.jsonl"), rows.map((row) => JSON.stringify(row) + "\n").join(""));
  const summary = usageSummary(rows, fixture.accepted, fixture.ms, rates);
  assert.equal(summary.estimatedCost, 0.12);

  const time = (work) => {
    const start = performance.now();
    work();
    return performance.now() - start;
  };
  const tokens = rows[0].tokens;
  const workload = () => {
    for (let n = 0; n < 10000; n++) beginRequest("sft.answer", "fixture", 0)?.(200, tokens);
  };
  const overhead = { off: [], on: [] };
  for (let n = 0; n < 9; n++) {
    for (const mode of n % 2 ? ["off", "on"] : ["on", "off"]) {
      const ms = time(() => (mode === "off" ? workload() : withUsage(JSON.stringify, workload)));
      if (n >= 2) overhead[mode].push(ms);
    }
  }

  // Counterfactual workload. No network, quality claim or provider billing.
  // 100 independent requests, 4 worker slots, 1 s model time + 200 ms overhead.
  const topology = [];
  for (const [mode, batch, merge, route, cache] of [
    ["control", 1, false, false, false],
    ["batch", 5, false, false, false],
    ["merged_context", 5, true, false, false],
    ["pre_route", 1, false, true, false],
    ["prefix_cache", 1, false, false, true],
  ]) {
    const requests = 100 / batch;
    const savedPrefix = merge ? (batch - 1) * 800 : 0;
    const cached = cache ? 99 * 800 : 0;
    const modelMs = 1000 * batch;
    // Routing scenario assumes a 20% prefilter and full original review on remaining rows.
    const full = route ? 80 : requests;
    const serviceMs = Math.ceil(full / 4) * (modelMs + 200) + (route ? 25 * 400 : 0);
    const input = full * (1000 * batch - savedPrefix) - cached;
    const output = full * 250 * batch;
    const sim = (input * 2 + output * 8 + cached * 0.2) / 1e6 + (route ? 100 * 0.0005 : 0);
    topology.push({ mode, full, serviceMs, sim, preFilter: route ? 100 : 0 });
  }
  save("experiments", { sql, fixture, summary, overhead, topology });
  console.table(topology);
  console.log(fixture, summary);
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
