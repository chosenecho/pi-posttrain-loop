import {
  usageSummary,
  type RequestUsage,
  type Tokens,
} from "../../shared/usage.js";
export type Rates = Tokens & { currency: string };
export function report(
  rows: RequestUsage[],
  accepted: number,
  elapsedMs: number,
  rates?: Rates,
) {
  const known = rows.filter(
    (r) => r.tokens && (r.cacheReported || r.tokens.cacheRead > 0),
  );
  let read = 0,
    input = 0,
    hits = 0;
  for (const row of known) {
    const t = row.tokens!;
    read += t.cacheRead;
    input += t.input + t.cacheRead + t.cacheWrite;
    if (t.cacheRead > 0) hits++;
  }
  const pricing = rates
    ? {
        currency: rates.currency,
        version: "run",
        perMillion: Object.fromEntries(rows.map((r) => [r.modelHash, rates])),
      }
    : undefined;
  const summary = usageSummary(
    rows,
    accepted,
    elapsedMs,
    known.length === rows.length ? pricing : undefined,
  );
  return {
    ...summary,
    hits,
    zero: known.length - hits,
    unknown: rows.length - known.length,
    coverage: rows.length ? known.length / rows.length : null,
    hitRate: input ? read / input : null,
    msPerAccepted: accepted ? elapsedMs / accepted : null,
  };
}
