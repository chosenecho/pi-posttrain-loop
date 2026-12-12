import type { DpoPairwiseDecision, DpoScreenDecision } from "./roles.js";
import type { JudgeSample } from "./store/index.js";

export type Screening = DpoScreenDecision & { readonly eligibleChosen: boolean };
export interface ScreenedCandidate {
  readonly sample: Pick<JudgeSample, "id" | "answerText">;
  readonly screen: Screening;
}

function penalty(s: Screening): number {
  return (s.hedging ? 2 : 0) + (s.aiTone === 2 ? 2 : 0) + (s.stanceOk ? 0 : 1);
}

// Strict comparisons preserve sampling order for tied candidates.
export function selectPairCandidates(candidates: readonly ScreenedCandidate[], minScoreGap: number) {
  let hi: ScreenedCandidate | undefined;
  for (const c of candidates) {
    if (c.screen.eligibleChosen && (!hi || c.screen.score > hi.screen.score)) hi = c;
  }
  if (!hi) return null;

  let lo: ScreenedCandidate | undefined;
  let priority = -1;
  for (const c of candidates) {
    if (c.sample.id === hi.sample.id) continue;
    const s = c.screen;
    // Prefer a disqualified response, then a larger penalty, then a lower score.
    const severity = penalty(s);
    const rank = severity > 0 || !s.eligibleChosen || s.hallucinated ? severity + 1 : 0;
    if (!lo || rank > priority || (rank === priority && s.score < lo.screen.score)) {
      lo = c;
      priority = rank;
    }
  }
  return lo && (priority > 0 || hi.screen.score - lo.screen.score >= minScoreGap) ? { hi, lo } : null;
}

export function decidePair(
  hi: ScreenedCandidate, lo: ScreenedCandidate,
  forward: DpoPairwiseDecision, reverse: DpoPairwiseDecision, allowSlightWin: boolean,
) {
  const swapped = forward.winner === "B" && reverse.winner === "A" && lo.screen.eligibleChosen;
  const consistent = forward.margin !== "tie" && reverse.margin !== "tie" &&
    (swapped || (forward.winner === "A" && reverse.winner === "B"));
  const tied = forward.winner === "tie" && reverse.winner === "tie";
  const clear = Number(forward.margin === "clear_win") + Number(reverse.margin === "clear_win");
  const accepted = consistent && (clear === 2 || (allowSlightWin && clear === 1));
  return {
    chosenSampleId: swapped ? lo.sample.id : hi.sample.id,
    rejectedSampleId: swapped ? hi.sample.id : lo.sample.id,
    consistent,
    margin: consistent ? (clear === 2 ? "clear_win" : "slight_win") : (tied ? "tie" : "inconsistent"),
    decision: accepted ? "accept" : "reject",
  } as const;
}
