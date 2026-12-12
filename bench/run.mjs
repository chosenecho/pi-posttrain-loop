import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { replay, seed } from "./fixture.mjs";
import * as current from "../src/sft/workflows.ts";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const dir = mkdtempSync(join(tmpdir(), "ppl-bench-"));
const reports = [];
const full = process.argv.includes("--full");
const statusOnly = process.argv.includes("--status-only");
const replayOnly = process.argv.includes("--replay-only");
const implementations = { current };
const times = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)], min: sorted[0], max: sorted.at(-1), values };
};
async function status(count, size, pct) {
  const dbPath = join(dir, [count, size, pct].join("-") + ".db");
  seed(dbPath, count, size, pct);
  const measurements = {};
  let canonical;
  for (let i = 0; i < 9; i++) {
    const variants = Object.entries(implementations);
    for (const [name, impl] of i % 2 ? variants.reverse() : variants) {
      const start = performance.now();
      const { db, ...report } = await impl.getSftStatus({ dbPath });
      const ms = performance.now() - start;
      canonical ??= report;
      assert.deepEqual(report, canonical);
      assert.equal(report.processedMaterials, Math.ceil((count * pct) / 100));
      if (i >= 2) (measurements[name] ??= []).push(ms);
    }
  }
  const ms = Object.fromEntries(Object.entries(measurements).map(([k, v]) => [k, times(v)]));
  const speedup = ms.baseline ? ms.baseline.median / ms.current.median : undefined;
  reports.push({ count, size, pct, ms, speedup, canonical });
  console.log({ count, size, pct, current: ms.current.median, baseline: ms.baseline?.median, speedup });
}

try {
  mkdirSync("output/bench", { recursive: true });
  if (existsSync("output/bench/baseline/manifest.json"))
    implementations.baseline = await import("../output/bench/baseline/src/sft/workflows.ts");
  const startup = {};
  for (let i = 0; !statusOnly && i < 9; i++) {
    const variants = Object.keys(implementations);
    for (const name of i % 2 ? variants.reverse() : variants) {
      const start = performance.now();
      const child = spawnSync(process.execPath, ["--import", "tsx", "src/cli/index.ts", "--help"], {
        cwd: name === "baseline" ? "output/bench/baseline" : ".",
        encoding: "utf8",
      });
      assert.equal(child.status, 0, child.stderr);
      const entry = (startup[name] ??= { values: [], sha256: hash(child.stdout) });
      assert.equal(hash(child.stdout), entry.sha256);
      if (i >= 2) entry.values.push(performance.now() - start);
    }
  }
  if (startup.baseline) assert.equal(startup.baseline.sha256, startup.current.sha256);
  for (const name of Object.keys(startup)) console.log(name, "CLI ms", times(startup[name].values).median);
  const replays = {};
  const samples = {},
    stageTimes = {};
  let oracle;
  for (let i = 0; !statusOnly && i < 9; i++) {
    const variants = Object.entries(implementations);
    for (const [name, impl] of i % 2 ? variants.reverse() : variants) {
      const { ms, stages, ...result } = await replay(dir, name + i, impl);
      if (i >= 2) for (const [stage, t] of Object.entries(stages)) (stageTimes[name + "." + stage] ??= []).push(t);
      oracle ??= result;
      assert.deepEqual(result, oracle);
      if (i >= 2) (samples[name] ??= []).push(ms);
    }
  }
  for (const [name, values] of Object.entries(samples)) replays[name] = { ...oracle, ms: times(values) };
  console.log({
    stages: Object.fromEntries(Object.entries(stageTimes).map(([k, v]) => [k, times(v).median])),
    oracle,
    ms: Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, times(v).median])),
  });
  for (const [n, size, pct] of replayOnly
    ? []
    : [
        [0, 64, 0],
        [1000, 64, 0],
        [1000, 20000, 0],
        [1000, 256, 99],
        ...(full ? [10000, 100000].flatMap((n) => [0, 50, 99].map((pct) => [n, 64, pct])) : []),
      ]) {
    await status(n, size, pct);
  }
  writeFileSync(
    statusOnly
      ? "output/bench/status.json"
      : replayOnly
        ? "output/bench/replay.json"
        : full
          ? "output/bench/full.json"
          : "output/bench/results.json",
    JSON.stringify(
      {
        runtime: process.version,
        platform: process.platform,
        startup,
        peakProcessRssKiB: process.resourceUsage().maxRSS,
        reports,
        replays,
        stageTimes,
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
