import { mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import { usageSummary } from "../src/shared/usage.ts";

// Count only known synthetic units for the named fixture. Times include the test harness.
const cases = [
  ["ingest", "ingest", "end-to-end offline fetch"],
  ["cpt", "cpt-pipeline", "E2E CPT pipeline|v3_synthesis workflow"],
  ["sft", "corpus", "atomic SFT CLI"],
  ["cot", "cot", "end-to-end CoT"],
  ["textbook", "textbook", "TEXTBOOK staged workflows"],
  ["dpo", "dpo", "DPO end-to-end"],
  ["eval", "eval-recovery", "resume skips committed"],
];
const checks = [];
for (const [pipeline, suite, pattern] of cases) {
  const start = performance.now();
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--test", "--test-reporter=spec", "--test-name-pattern", pattern, "test/" + suite + ".test.ts"],
    { encoding: "utf8", timeout: 180000 },
  );
  const tests = result.stdout.match(/^✔ .+$/gm);
  if (result.status !== 0 || !tests?.length) throw Error(pipeline + " failed: " + result.stdout + result.stderr);
  checks.push({ pipeline, passed: tests.length, wallMs: performance.now() - start });
}
console.table(checks);

// Capacity model, never an invoice. Independent fixture units, including paid failures.
const modelHash = createHash("sha256").update("offline-only").digest("hex");
const rate = {
  currency: "SIM",
  version: "synthetic-v1",
  perMillion: { [modelHash]: { input: 2, cacheRead: 0.2, cacheWrite: 2, output: 8 } },
};
const forecasts = [];
for (const [pipeline, unit, roles] of [
  ["sft", "dialogue", ["question", "answer", "judge"]],
  ["textbook", "dialogue", ["scenario", "plan", "solve", "judge"]],
  ["cpt", "rewrite", ["tier", "rewrite", "judge"]],
  ["cot", "turn", ["writer", "judge"]],
  ["dpo", "pair", ["sample", "sample", "screen", "screen", "forward", "reverse"]],
  ["eval", "graded turn", ["candidate", "grader"]],
]) {
  for (const [label, yieldRate, retryEvery, latencyMs] of [
    ["low-waste", 0.9, 20, 1000],
    ["high-waste", 0.5, 5, 3000],
  ]) {
    const rows = [];
    for (let i = 0; i < 100; i++)
      for (const role of roles) {
        const retry = i % retryEvery === 0;
        for (let attempt = 1; attempt <= (retry ? 2 : 1); attempt++)
          rows.push({
            modelHash,
            role,
            request: rows.length + 1,
            attempt,
            status: retry && attempt === 1 ? 503 : 200,
            networkMs: latencyMs,
            tokens: { input: 1000, output: 250, cacheRead: 0, cacheWrite: 0 },
          });
      }
    const accepted = 100 * yieldRate;
    const rampMs = (rows.length * latencyMs) / 4;
    const summary = usageSummary(rows, accepted, rampMs, rate);
    const perRole = Object.entries(Object.groupBy(rows, (r) => r.role))
      .map(([role, requests]) => ({
        role,
        requests: requests.length,
        failures: requests.filter((r) => r.status !== 200).length,
        cost: usageSummary(requests, accepted, rampMs, rate).estimatedCost,
        serviceMs: requests.length * latencyMs,
      }))
      .sort((a, b) => b.cost - a.cost);
    forecasts.push({
      pipeline,
      unit,
      label,
      perRole,
      summary,
      for10000: {
        hours: 10000 / summary.acceptedPerHour,
        sim: 10000 * summary.costPerAccepted,
        outputBytes: 10000 * 4096,
        auditBytes: Math.ceil((10000 * rows.length) / accepted) * 512,
      },
    });
  }
}
mkdirSync("output/bench", { recursive: true });
writeFileSync(
  "output/bench/offline.json",
  JSON.stringify(
    {
      note: "Scenario model only. Assumed 4 busy slots, 4 KiB per output and 512 bytes per request record. Excludes DB and input storage.",
      checks,
      forecasts,
    },
    null,
    2,
  ),
);
