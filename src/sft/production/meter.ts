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
  delivered?: number,
) {
  const pricing = rates
    ? {
        currency: rates.currency,
        version: "run",
        perMillion: Object.fromEntries(rows.map((r) => [r.modelHash, rates])),
      }
    : undefined;
  const summary = usageSummary(rows, accepted, elapsedMs, pricing, delivered);
  return {
    ...summary,
    ...summary.cache,
    msPerAccepted: accepted ? elapsedMs / accepted : null,
  };
}
