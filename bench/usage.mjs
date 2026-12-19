import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { usageSummary } from "../src/shared/usage.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { delivered: { type: "string" }, accepted: { type: "string" }, "elapsed-ms": { type: "string" }, pricing: { type: "string" } },
});
const accepted = Number(values.accepted);
const delivered = values.delivered === undefined ? undefined : Number(values.delivered);
if (delivered !== undefined && (!Number.isSafeInteger(delivered) || delivered < 0 || delivered > accepted))
  throw Error("--delivered must be a non-negative integer no greater than --accepted");
const elapsed = Number(values["elapsed-ms"]);
if (
  !positionals.length ||
  !Number.isSafeInteger(accepted) ||
  accepted < 0 ||
  !Number.isFinite(elapsed) ||
  elapsed <= 0
) {
  throw Error("Expected <log.jsonl> ... --accepted <accepted> [--delivered <unique outputs>] --elapsed-ms <wall time> [--pricing <file.json>]");
}
const pricing = values.pricing ? JSON.parse(readFileSync(values.pricing, "utf8")) : undefined;
if (pricing && (!pricing.currency || !pricing.version || !pricing.perMillion)) throw Error("Incomplete price table");
const entries = [];
const perFile = new Set();
for (const path of positionals) {
  const content = readFileSync(path, "utf8");
  if (!content.endsWith("\n") || perFile.has(content)) throw Error("Incomplete or repeated usage file");
  perFile.add(content);
  const rows = content
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line))
    .sort((a, b) => a.request - b.request);
  for (const [i, row] of rows.entries()) {
    if (row.request !== i + 1 || !Number.isFinite(row.startMs) || !Number.isFinite(row.networkMs)) {
      throw Error("Invalid timeline or missing request");
    }
    entries.push({ ...row, request: entries.length + 1 });
  }
}

const summarize = (rows) => usageSummary(rows, accepted, elapsed, pricing, delivered);
const byRole = Object.entries(Object.groupBy(entries, (row) => row.role)).map(([role, rows]) => {
  const failed = rows.filter((r) => !(r.status >= 200 && r.status < 300));
  const total = summarize(rows);
  return {
    role,
    requests: rows.length,
    unknown: rows.length - total.known,
    tokens: total.total,
    cache: total.cache,
    estimatedCost: total.estimatedCost,
    failedRequests: failed.length,
    failedCost: failed.length ? summarize(failed).estimatedCost : 0,
    retries: rows.filter((r) => r.round === 1 && r.attempt > 1).length,
    queueMs: rows.reduce((s, r) => s + r.queueMs, 0),
    backoffMs: rows.reduce((s, r) => s + r.backoffMs, 0),
    networkMs: rows.reduce((s, r) => s + r.networkMs, 0),
  };
});
const rank = (key) =>
  byRole
    .filter((row) => row[key] !== null)
    .sort((a, b) => b[key] - a[key])
    .map((row) => row.role);
console.log(
  JSON.stringify(
    {
      ...summarize(entries),
      byRole,
      ranking: { estimatedCost: rank("estimatedCost"), failedCost: rank("failedCost"), networkMs: rank("networkMs") },
      note: "Network time is additive service time, including overlaps. Failure here means HTTP or transport failure only.",
    },
    null,
    2,
  ),
);
