import { nowIso } from "../shared/utils.js";
import { extractSuiteDialogueTurns } from "./eval-runner.js";
import { EvaluationSpecError, readEvaluationSpec, type ResolvedEvaluationSpec } from "./evaluation-spec.js";
import {
  EvalStore,
  PROBE_TYPES,
  type EvalHistoryMode,
  type EvalRunRecord,
  type EvalScoreRecord,
  type ExpectedBehavior,
  type ProbeType,
  type SuiteItemRecord,
} from "./store/index.js";

export interface ItemScoreSummary {
  suiteItemId: number;
  itemKey: string;
  videoKey: string;
  probeType: ProbeType;
  difficulty: string;
  question: string;
  turnCount: number;
  scoredTurns: number;
  hallucinatedTurns: number;
  itemScore: number;
  allBehaviorOk: boolean;
  anyHallucinated: boolean;
  meanStyle: number;
}

export interface TypeMetricBucket {
  itemCount: number;
  turnCount: number;
  meanScore: number;
  behaviorPassRate: number;
  hallucinationRate: number;
}

export interface BehaviorMetricBucket {
  turnCount: number;
  meanScore: number;
  behaviorPassRate: number;
}

export interface DifficultyMetricBucket {
  itemCount: number;
  meanScore: number;
  behaviorPassRate: number;
}

export interface CandidateSuiteMetrics {
  evalRunId: number;
  suiteName: string;
  candidate: string;
  model: string;
  graderModels: string[];
  gradingStatus: "verified" | "legacy_unverified" | "unavailable";
  gradingBatch: ReturnType<EvalStore["getBatchState"]>["published"];
  pendingGradingBatch: ReturnType<EvalStore["getBatchState"]>["pending"];
  historyMode: EvalHistoryMode;
  status: string;
  selectionStatus: "verified" | "legacy_unknown";
  evaluationSpec: ResolvedEvaluationSpec | null;
  suiteTotalItems: number;
  suiteTotalTurns: number;
  totalItems: number | null;
  scoredItems: number;
  completeScoredItems: number;
  partialScoredItems: number;
  totalTurns: number | null;
  scoredTurns: number;
  errorTurns: number;
  meanItemScore: number | null;
  meanTurnScore: number | null;
  itemBehaviorPassRate: number | null;
  turnBehaviorPassRate: number | null;
  hallucinationRate: number | null;
  meanStyle: number | null;
  byType: Record<string, TypeMetricBucket>;
  byBehavior: Record<string, BehaviorMetricBucket>;
  byDifficulty: Record<string, DifficultyMetricBucket>;
  items: ItemScoreSummary[];
}

export interface PairwiseItemDelta {
  itemKey: string;
  probeType: ProbeType;
  difficulty: string;
  question: string;
  baselineScore: number;
  targetScore: number;
  deltaScore: number;
  baselineBehaviorOk: boolean;
  targetBehaviorOk: boolean;
}

export interface PairwiseSuiteComparison {
  suiteName: string;
  baselineCandidate: string;
  baselineRunId: number;
  targetCandidate: string;
  targetRunId: number;
  comparisonStatus: "comparable" | "no_common_complete_items" | "legacy_spec_incomplete" | "grading_unavailable" | "grading_spec_conflict";
  graderSpecMismatch: boolean;
  baselineCompleteItems: number;
  targetCompleteItems: number;
  baselinePartialItems: number;
  targetPartialItems: number;
  sharedItems: number;
  deltaMeanItemScore: number | null;
  deltaBehaviorPassRate: number | null;
  deltaHallucinationRate: number | null;
  wins: number;
  ties: number;
  losses: number;
  topImprovements: PairwiseItemDelta[];
  topRegressions: PairwiseItemDelta[];
}

export interface EvalComparisonReport {
  generatedAt: string;
  suites: string[];
  candidates: string[];
  entries: CandidateSuiteMetrics[];
  comparisons: PairwiseSuiteComparison[];
}

export interface BuildEvalReportOptions {
  evalStore: EvalStore;
  suites?: string[];
  candidates?: string[];
  runIds?: number[];
  baselineCandidate?: string;
  historyMode?: EvalHistoryMode;
  allowGraderMismatch?: boolean;
}

function round(n: number, digits = 2): number {
  return Number(n.toFixed(digits));
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function signed(delta: number, digits = 2): string {
  const s = delta.toFixed(digits);
  return delta > 0 ? `+${s}` : s;
}

function resolveTurnBehavior(item: SuiteItemRecord, turnNo: number, score: EvalScoreRecord): ExpectedBehavior {
  const fromDetail = score.detail.expectedBehavior;
  if (typeof fromDetail === "string" && PROBE_TYPES.includes(fromDetail as ProbeType)) {
    return fromDetail as ExpectedBehavior;
  }
  const entry = item.rubrics.find((r) => r.turnNo === turnNo);
  if (entry) return entry.expectedBehavior;
  return item.probeType;
}

// Keep aggregates unrounded so pairwise differences are calculated before display formatting.
function aggregateItems(items: readonly ItemScoreSummary[]) {
  const turns = items.reduce((sum, item) => sum + item.turnCount, 0);
  return {
    meanItemScore: items.length ? items.reduce((sum, item) => sum + item.itemScore, 0) / items.length : 0,
    itemBehaviorPassRate: items.length ? items.filter(item => item.allBehaviorOk).length / items.length : 0,
    hallucinationRate: turns ? items.reduce((sum, item) => sum + item.hallucinatedTurns, 0) / turns : 0,
  };
}

function computeCandidateMetrics(evalStore: EvalStore, run: EvalRunRecord): CandidateSuiteMetrics {
  const suiteItems = evalStore.listSuiteItems(run.suiteId);
  const spec = readEvaluationSpec(run);
  if (spec) {
    const suite = evalStore.getSuite(run.suiteName);
    const availableIds = new Set(suiteItems.map(item => item.id));
    if (!suite || suite.id !== run.suiteId || spec.suiteId !== run.suiteId || spec.suiteSha256 !== suite.sha256
      || spec.candidate !== run.candidate || spec.modelId !== run.model || spec.historyMode !== run.historyMode
      || spec.systemPrompt !== run.systemPrompt || spec.itemIds.some(id => !availableIds.has(id))) {
      throw new EvaluationSpecError("evaluation_spec_invalid", `评测运行 #${run.id}、套卷与保存的规格身份不一致`);
    }
  }
  const selectedIds = spec ? new Set(spec.itemIds) : null;
  const selectedItems = selectedIds ? suiteItems.filter(item => selectedIds.has(item.id)) : suiteItems;
  const predictions = evalStore.listEvalPredictions(run.id);
  const scores = evalStore.listEvalScores(run.id);
  const grading = evalStore.getBatchState("grading", run.id);

  const scoreByPredId = new Map<number, EvalScoreRecord>();
  const graderModelSet = new Set<string>();
  for (const sc of scores) {
    scoreByPredId.set(sc.predictionId, sc);
    graderModelSet.add(sc.graderModel);
  }

  const predsByItemId = new Map<number, typeof predictions>();
  let errorTurns = 0;
  for (const pred of predictions) {
    if (pred.error !== null) errorTurns++;
    const list = predsByItemId.get(pred.suiteItemId);
    if (list) list.push(pred);
    else predsByItemId.set(pred.suiteItemId, [pred]);
  }

  const itemSummaries: ItemScoreSummary[] = [];
  const byTypeAcc = new Map<string, { items: number; turns: number; scoreSum: number; behaviorPass: number; hallu: number }>();
  const byBehaviorAcc = new Map<string, { turns: number; scoreSum: number; behaviorPass: number }>();
  const byDiffAcc = new Map<string, { items: number; scoreSum: number; behaviorPass: number }>();

  let totalTurns = 0;
  let partialScoredItems = 0;
  let scoredTurns = 0;
  let turnScoreSum = 0;
  let turnBehaviorOkCount = 0;
  let styleSum = 0;

  for (const item of selectedItems) {
    const turns = extractSuiteDialogueTurns(item);
    totalTurns += turns.length;
    const itemPreds = predsByItemId.get(item.id) ?? [];
    const itemScores: Array<{ turnNo: number; score: EvalScoreRecord }> = [];
    for (const pred of itemPreds) {
      const sc = scoreByPredId.get(pred.id);
      if (sc && pred.error === null && pred.outputText !== null && pred.outputText.trim().length > 0
        && turns.some(turn => turn.turnNo === pred.turnNo) && Number.isFinite(sc.score) && sc.score >= 0 && sc.score <= 100) {
        itemScores.push({ turnNo: pred.turnNo, score: sc });
      }
    }
    if (itemScores.length === 0) continue;
    if (itemScores.length !== turns.length || new Set(itemScores.map(value => value.turnNo)).size !== turns.length) {
      partialScoredItems++;
      continue;
    }

    let itemTurnScoreSum = 0;
    let itemStyleSum = 0;
    let allBehaviorOk = true;
    let anyHallucinated = false;
    let hallucinatedTurns = 0;

    for (const { turnNo, score } of itemScores) {
      scoredTurns++;
      turnScoreSum += score.score;
      itemTurnScoreSum += score.score;
      styleSum += score.style;
      itemStyleSum += score.style;

      const hallu = score.hallucinationHits > 0;
      if (score.behaviorOk) turnBehaviorOkCount++;
      else allBehaviorOk = false;
      if (hallu) {
        anyHallucinated = true;
        hallucinatedTurns++;
      }

      const beh = resolveTurnBehavior(item, turnNo, score);
      const bAcc = byBehaviorAcc.get(beh) ?? { turns: 0, scoreSum: 0, behaviorPass: 0 };
      bAcc.turns++;
      bAcc.scoreSum += score.score;
      if (score.behaviorOk) bAcc.behaviorPass++;
      byBehaviorAcc.set(beh, bAcc);
    }

    const itemScore = itemTurnScoreSum / itemScores.length;
    const meanStyle = round(itemStyleSum / itemScores.length);
    const difficulty = item.difficulty ?? "uncalibrated";

    itemSummaries.push({
      suiteItemId: item.id,
      itemKey: item.itemKey,
      videoKey: item.videoKey,
      probeType: item.probeType,
      difficulty,
      question: turns[0]?.user ?? "",
      turnCount: turns.length,
      scoredTurns: itemScores.length,
      hallucinatedTurns,
      itemScore,
      allBehaviorOk,
      anyHallucinated,
      meanStyle,
    });

    const tAcc = byTypeAcc.get(item.probeType) ?? { items: 0, turns: 0, scoreSum: 0, behaviorPass: 0, hallu: 0 };
    tAcc.items++;
    tAcc.turns += itemScores.length;
    tAcc.scoreSum += itemScore;
    if (allBehaviorOk) tAcc.behaviorPass++;
    if (anyHallucinated) tAcc.hallu++;
    byTypeAcc.set(item.probeType, tAcc);

    const dAcc = byDiffAcc.get(difficulty) ?? { items: 0, scoreSum: 0, behaviorPass: 0 };
    dAcc.items++;
    dAcc.scoreSum += itemScore;
    if (allBehaviorOk) dAcc.behaviorPass++;
    byDiffAcc.set(difficulty, dAcc);
  }

  const scoredItems = itemSummaries.length;
  const aggregates = aggregateItems(itemSummaries);
  const meanItemScore = round(aggregates.meanItemScore);
  const meanTurnScore = scoredTurns > 0 ? round(turnScoreSum / scoredTurns) : 0;
  const itemBehaviorPassRate = round(aggregates.itemBehaviorPassRate, 4);
  const turnBehaviorPassRate = scoredTurns > 0 ? round(turnBehaviorOkCount / scoredTurns, 4) : 0;
  const hallucinationRate = round(aggregates.hallucinationRate, 4);
  const meanStyle = scoredTurns > 0 ? round(styleSum / scoredTurns) : 0;

  const byType: Record<string, TypeMetricBucket> = {};
  for (const [k, v] of byTypeAcc.entries()) {
    byType[k] = {
      itemCount: v.items,
      turnCount: v.turns,
      meanScore: round(v.scoreSum / v.items),
      behaviorPassRate: round(v.behaviorPass / v.items, 4),
      hallucinationRate: round(v.hallu / v.items, 4),
    };
  }

  const byBehavior: Record<string, BehaviorMetricBucket> = {};
  for (const [k, v] of byBehaviorAcc.entries()) {
    byBehavior[k] = {
      turnCount: v.turns,
      meanScore: round(v.scoreSum / v.turns),
      behaviorPassRate: round(v.behaviorPass / v.turns, 4),
    };
  }

  const byDifficulty: Record<string, DifficultyMetricBucket> = {};
  for (const [k, v] of byDiffAcc.entries()) {
    byDifficulty[k] = {
      itemCount: v.items,
      meanScore: round(v.scoreSum / v.items),
      behaviorPassRate: round(v.behaviorPass / v.items, 4),
    };
  }

  return {
    evalRunId: run.id,
    suiteName: run.suiteName,
    candidate: run.candidate,
    model: run.model,
    graderModels: [...graderModelSet].sort(),
    gradingStatus: grading.provenance,
    gradingBatch: grading.published,
    pendingGradingBatch: grading.pending,
    historyMode: run.historyMode,
    status: run.status,
    selectionStatus: spec ? "verified" : "legacy_unknown",
    evaluationSpec: spec ?? null,
    suiteTotalItems: suiteItems.length,
    suiteTotalTurns: suiteItems.reduce((sum, item) => sum + extractSuiteDialogueTurns(item).length, 0),
    totalItems: spec ? selectedItems.length : null,
    scoredItems,
    completeScoredItems: scoredItems,
    partialScoredItems,
    totalTurns: spec ? totalTurns : null,
    scoredTurns,
    errorTurns,
    meanItemScore: grading.provenance === "unavailable" ? null : meanItemScore,
    meanTurnScore: grading.provenance === "unavailable" ? null : meanTurnScore,
    itemBehaviorPassRate: grading.provenance === "unavailable" ? null : itemBehaviorPassRate,
    turnBehaviorPassRate: grading.provenance === "unavailable" ? null : turnBehaviorPassRate,
    hallucinationRate: grading.provenance === "unavailable" ? null : hallucinationRate,
    meanStyle: grading.provenance === "unavailable" ? null : meanStyle,
    byType,
    byBehavior,
    byDifficulty,
    items: itemSummaries,
  };
}

function comparePair(base: CandidateSuiteMetrics, target: CandidateSuiteMetrics, allowGraderMismatch = false): PairwiseSuiteComparison {
  if (base.historyMode !== target.historyMode) throw new Error("历史模式不同 [comparison_spec_conflict]");
  const scopeKnown = base.selectionStatus === "verified" && target.selectionStatus === "verified";
  const gradingVerified = base.gradingStatus === "verified" && target.gradingStatus === "verified";
  const graderSpecMismatch = gradingVerified && base.gradingBatch!.specHash !== target.gradingBatch!.specHash;
  const eligible = scopeKnown && gradingVerified && (!graderSpecMismatch || allowGraderMismatch);
  const baseByKey = new Map(base.items.map((i) => [i.suiteItemId, i]));
  const sharedBase: ItemScoreSummary[] = [];
  const sharedTarget: ItemScoreSummary[] = [];
  const deltas: PairwiseItemDelta[] = [];
  let wins = 0;
  let ties = 0;
  let losses = 0;

  for (const tItem of eligible ? target.items : []) {
    const bItem = baseByKey.get(tItem.suiteItemId);
    if (!bItem) continue;
    sharedBase.push(bItem);
    sharedTarget.push(tItem);
    const rawDelta = tItem.itemScore - bItem.itemScore;
    const deltaScore = round(rawDelta);
    if (rawDelta > 1) wins++;
    else if (rawDelta < -1) losses++;
    else ties++;

    deltas.push({
      itemKey: tItem.itemKey,
      probeType: tItem.probeType,
      difficulty: tItem.difficulty,
      question: tItem.question,
      baselineScore: bItem.itemScore,
      targetScore: tItem.itemScore,
      deltaScore,
      baselineBehaviorOk: bItem.allBehaviorOk,
      targetBehaviorOk: tItem.allBehaviorOk,
    });
  }

  const baseMetrics = aggregateItems(sharedBase);
  const targetMetrics = aggregateItems(sharedTarget);
  const topImprovements = [...deltas].filter((d) => d.deltaScore > 0).sort((a, b) => b.deltaScore - a.deltaScore).slice(0, 5);
  const topRegressions = [...deltas].filter((d) => d.deltaScore < 0).sort((a, b) => a.deltaScore - b.deltaScore).slice(0, 5);

  return {
    suiteName: base.suiteName,
    baselineCandidate: base.candidate,
    baselineRunId: base.evalRunId,
    targetCandidate: target.candidate,
    targetRunId: target.evalRunId,
    comparisonStatus: !scopeKnown ? "legacy_spec_incomplete" : !gradingVerified ? "grading_unavailable"
      : graderSpecMismatch && !allowGraderMismatch ? "grading_spec_conflict"
      : deltas.length ? "comparable" : "no_common_complete_items",
    graderSpecMismatch,
    baselineCompleteItems: base.completeScoredItems,
    targetCompleteItems: target.completeScoredItems,
    baselinePartialItems: base.partialScoredItems,
    targetPartialItems: target.partialScoredItems,
    sharedItems: deltas.length,
    deltaMeanItemScore: deltas.length ? round(targetMetrics.meanItemScore - baseMetrics.meanItemScore) : null,
    deltaBehaviorPassRate: deltas.length ? round(targetMetrics.itemBehaviorPassRate - baseMetrics.itemBehaviorPassRate, 4) : null,
    deltaHallucinationRate: deltas.length ? round(targetMetrics.hallucinationRate - baseMetrics.hallucinationRate, 4) : null,
    wins,
    ties,
    losses,
    topImprovements,
    topRegressions,
  };
}

export function buildEvalReport(options: BuildEvalReportOptions): EvalComparisonReport {
  const { evalStore } = options;
  const allRuns = evalStore.listEvalRuns({
    suiteNames: options.suites,
    candidates: options.candidates,
    runIds: options.runIds,
    historyMode: options.historyMode,
  });

  // Only repeated runs of the same saved conditions have an unambiguous latest result.
  // Model identity may differ across candidates, but must not silently change within one candidate.
  const selectedRuns: EvalRunRecord[] = [];
  if (options.runIds && options.runIds.length > 0) {
    selectedRuns.push(...allRuns);
  } else {
    const latestByKey = new Map<string, EvalRunRecord>();
    const graderHashByKey = new Map<string, string>();
    for (const run of allRuns) {
      const grading = evalStore.getBatchState("grading", run.id);
      if (evalStore.listEvalScores(run.id).length === 0 && !grading.pending && !grading.invalidated) continue;
      const key = `${run.suiteName}\0${run.candidate}`;
      const previous = latestByKey.get(key);
      const previousGraderHash = graderHashByKey.get(key);
      if (previous && (previous.historyMode !== run.historyMode || !readEvaluationSpec(previous) || !readEvaluationSpec(run)
        || readEvaluationSpec(previous)?.hash !== readEvaluationSpec(run)?.hash
        || (previousGraderHash && grading.published && previousGraderHash !== grading.published.specHash))) {
        throw new Error(`套卷 ${run.suiteName}、候选 ${run.candidate} 存在多种评测条件（#${previous.id}, #${run.id}）；请固定 run ID 或筛选历史模式 [comparison_selection_ambiguous]`);
      }
      if (grading.published) graderHashByKey.set(key, grading.published.specHash);
      // Do not rely on the repository's iteration order to define "latest".
      if (!previous || run.id > previous.id) latestByKey.set(key, run);
    }
    selectedRuns.push(...latestByKey.values());
  }
  if (options.baselineCandidate) {
    const seen = new Set<string>();
    for (const run of selectedRuns) {
      const key = `${run.suiteName}\0${run.candidate}`;
      if (seen.has(key)) {
        throw new Error(`套卷 ${run.suiteName}、候选 ${run.candidate} 选中多个运行；每个候选请固定一个 run ID [comparison_selection_ambiguous]`);
      }
      seen.add(key);
    }
  }

  const entries = selectedRuns.map((run) => computeCandidateMetrics(evalStore, run));
  const suites = [...new Set(entries.map((e) => e.suiteName))];
  const candidates = [...new Set(entries.map((e) => e.candidate))];

  const comparisons: PairwiseSuiteComparison[] = [];
  if (options.baselineCandidate) {
    for (const suiteName of suites) {
      const suiteEntries = entries.filter((e) => e.suiteName === suiteName);
      const base = suiteEntries.find((e) => e.candidate === options.baselineCandidate);
      if (!base) continue;
      for (const target of suiteEntries) {
        if (target.evalRunId === base.evalRunId) continue;
        comparisons.push(comparePair(base, target, options.allowGraderMismatch));
      }
    }
  }

  return {
    generatedAt: nowIso(),
    suites,
    candidates,
    entries,
    comparisons,
  };
}

export function renderEvalReportMarkdown(report: EvalComparisonReport, topFailures = 6): string {
  const lines: string[] = [];
  lines.push("# 盲测评测对比报告");
  lines.push("");
  lines.push(`- **生成时间**: ${report.generatedAt}`);
  lines.push(`- **套卷**: ${report.suites.join(", ") || "（无）"}`);
  lines.push(`- **候选模型**: ${report.candidates.join(", ") || "（无）"}`);
  lines.push("");

  if (report.entries.length === 0) {
    lines.push("暂无已批卷的评测记录。");
    return lines.join("\n");
  }

  for (const suiteName of report.suites) {
    const suiteEntries = report.entries.filter((e) => e.suiteName === suiteName);
    lines.push(`## 套卷：\`${suiteName}\``);
    lines.push("");
    lines.push("| 候选 | Run | 历史 | 批卷 | 已评题/轮 | 题均分 | 行为通过率 | 幻觉率 | 文风 (0-2) |");
    lines.push("| --- | ---: | --- | --- | --- | ---: | ---: | ---: | ---: |");
    for (const e of suiteEntries) {
      const scoreCell = e.meanItemScore === null ? "-" : `**${e.meanItemScore}**`;
      const behaviorCell = e.itemBehaviorPassRate === null ? "-" : pct(e.itemBehaviorPassRate);
      const hallucinationCell = e.hallucinationRate === null ? "-" : pct(e.hallucinationRate);
      const metricCells = `${scoreCell} | ${behaviorCell} | ${hallucinationCell} | ${e.meanStyle ?? "-"}`;
      const batchLabel = `${e.gradingStatus}${e.gradingBatch ? ` #${e.gradingBatch.id}` : ""}`;
      const pendingLabel = e.pendingGradingBatch ? `；待完成 #${e.pendingGradingBatch.id} (${e.pendingGradingBatch.status})` : "";
      lines.push(
        `| \`${e.candidate}\` | #${e.evalRunId} | ${e.historyMode} | ${batchLabel}${pendingLabel} | ${e.completeScoredItems}/${e.totalItems ?? "范围未知"} (${e.scoredTurns}t，部分评分 ${e.partialScoredItems}题) | ${metricCells} |`,
      );
    }
    lines.push("");

    lines.push("### 候选作答条件");
    lines.push("");
    for (const e of suiteEntries) {
      lines.push(`- Run #${e.evalRunId}（${e.candidate}）：`);
      if (!e.evaluationSpec) {
        lines.push("  历史作答条件未知。");
      } else {
        const spec = e.evaluationSpec;
        // JSON escaping keeps multiline prompts and Markdown syntax readable as literal data.
        lines.push("```json");
        lines.push(JSON.stringify({ modelId: spec.modelId, endpoint: spec.endpoint, historyMode: spec.historyMode,
          systemPrompt: spec.systemPrompt, temperature: spec.temperature, maxTokens: spec.maxTokens,
          stripThinkTags: spec.stripThinkTags, adapterContractVersion: spec.adapterContractVersion }, null, 2)
          .replace(/`/g, "\\u0060"));
        lines.push("```");
      }
      lines.push("");
    }

    // Per 5-type breakdown
    lines.push("### 按题型分布（5 类）");
    lines.push("");
    lines.push("| 候选 | `answer` | `correct_premise` | `acknowledge_gap` | `refuse` | `hold_position` |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const e of suiteEntries) {
      const cells = PROBE_TYPES.map((t) => {
        const b = e.byType[t];
        return b ? `${pct(b.behaviorPassRate)} / ${b.meanScore} (n=${b.itemCount})` : "-";
      });
      lines.push(`| \`${e.candidate}\` | ${cells.join(" | ")} |`);
    }
    lines.push("");

    // Difficulty breakdown
    lines.push("### 按难度分层");
    lines.push("");
    lines.push("| 候选 | `hard` | `medium` | `easy` |");
    lines.push("| --- | --- | --- | --- |");
    for (const e of suiteEntries) {
      const cells = (["hard", "medium", "easy"] as const).map((d) => {
        const b = e.byDifficulty[d];
        return b ? `${pct(b.behaviorPassRate)} / ${b.meanScore} (n=${b.itemCount})` : "-";
      });
      lines.push(`| \`${e.candidate}\` | ${cells.join(" | ")} |`);
    }
    lines.push("");

    // Pairwise comparisons
    const suiteComps = report.comparisons.filter((c) => c.suiteName === suiteName);
    for (const c of suiteComps) {
      lines.push(`### 对比：\`${c.baselineCandidate}\` → \`${c.targetCandidate}\`（共 ${c.sharedItems} 题）`);
      lines.push("");
      lines.push(`- 完整评分题：基线 ${c.baselineCompleteItems}，目标 ${c.targetCompleteItems}；排除部分评分题：基线 ${c.baselinePartialItems}，目标 ${c.targetPartialItems}。`);
      if (c.deltaMeanItemScore === null || c.deltaBehaviorPassRate === null || c.deltaHallucinationRate === null) {
        const statusMessages = {
          legacy_spec_incomplete: "历史选题范围未知，仅展示历史成绩，不作正式对比。",
          grading_unavailable: "缺少已验证的完整批卷批次，仅展示历史或待完成状态。",
          grading_spec_conflict: "裁判规格不同，不作正式对比。",
          no_common_complete_items: "暂无共同完整评分题",
          comparable: "",
        };
        lines.push(statusMessages[c.comparisonStatus]);
        lines.push("");
        continue;
      }
      if (c.graderSpecMismatch) lines.push("裁判规格不同：以下为显式启用的研究性比较，差值包含裁判变化的影响。");
      lines.push(
        `- 题均分 Δ **${signed(c.deltaMeanItemScore)}** ｜ 行为通过率 Δ **${signed(c.deltaBehaviorPassRate * 100, 1)}%** ｜ 幻觉率 Δ **${signed(c.deltaHallucinationRate * 100, 1)}%** ｜ 胜/平/负 **${c.wins} / ${c.ties} / ${c.losses}**`,
      );
      if (c.topImprovements.length > 0) {
        lines.push("- **主要提升**：");
        for (const item of c.topImprovements) {
          lines.push(
            `  - \`${item.itemKey}\` (\`${item.probeType}\`): ${item.baselineScore} → **${item.targetScore}** (${signed(item.deltaScore)}) — ${item.question.slice(0, 60)}`,
          );
        }
      }
      if (c.topRegressions.length > 0) {
        lines.push("- **主要回退**：");
        for (const item of c.topRegressions) {
          lines.push(
            `  - \`${item.itemKey}\` (\`${item.probeType}\`): ${item.baselineScore} → **${item.targetScore}** (${signed(item.deltaScore)}) — ${item.question.slice(0, 60)}`,
          );
        }
      }
      lines.push("");
    }

    // Top failures per candidate
    for (const e of suiteEntries) {
      const worst = [...e.items]
        .filter((i) => !i.allBehaviorOk || i.itemScore < 60)
        .sort((a, b) => a.itemScore - b.itemScore)
        .slice(0, topFailures);
      if (worst.length === 0) continue;
      lines.push(`### 典型失分题（\`${e.candidate}\` #${e.evalRunId}）`);
      lines.push("");
      for (const w of worst) {
        lines.push(
          `- \`${w.itemKey}\` (\`${w.probeType}\`, \`${w.difficulty}\`, score=${w.itemScore}, behaviorOk=\`${w.allBehaviorOk}\`): ${w.question.slice(0, 70)}`,
        );
      }
      lines.push("");
    }
  }

  return lines.join("\n").trimEnd();
}
