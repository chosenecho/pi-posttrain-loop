import { createSeededRng, shuffleInPlace } from "../shared/utils.js";
import type { DpoAcceptedPairBundle } from "./store/index.js";

/** ms-swift DPO JSONL line (history pure text; final chosen & rejected_response keep full inline `<think> + answer`). */
export interface DpoTrainingSampleLine {
  readonly messages: Array<{
    readonly role: "system" | "user" | "assistant";
    readonly content: string;
  }>;
  readonly rejected_response: string;
}

export interface DpoExportRecord {
  readonly pairId: number;
  readonly promptId: number;
  readonly sourceProfile: string;
  readonly videoKey: string;
  readonly turnNo: number;
  readonly sample: DpoTrainingSampleLine;
}

export interface DpoExportDataset {
  readonly train: DpoExportRecord[];
  readonly val: DpoExportRecord[];
  readonly totalPairs: number;
  readonly trainVideoCount: number;
  readonly valVideoCount: number;
  readonly profileDistribution: Record<string, number>;
}

export function buildDpoTrainingLine(
  bundle: DpoAcceptedPairBundle,
  systemPrompt?: string,
): DpoTrainingSampleLine {
  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
  if (systemPrompt && systemPrompt.trim().length > 0) {
    messages.push({ role: "system", content: systemPrompt.trim() });
  }
  for (const turn of bundle.prompt.history) {
    messages.push({ role: turn.role, content: turn.content });
  }
  messages.push({ role: "user", content: bundle.prompt.question });
  messages.push({ role: "assistant", content: bundle.chosen.inlineText });

  return {
    messages,
    rejected_response: bundle.rejected.inlineText,
  };
}

export function buildDpoExportDataset(
  bundles: readonly DpoAcceptedPairBundle[],
  options: {
    systemPrompt?: string;
    shuffle?: boolean;
    seed?: number;
    valRatio?: number;
  } = {},
): DpoExportDataset {
  const seed = options.seed ?? 42;
  const rng = createSeededRng(seed);
  const valRatio = options.valRatio;
  if (valRatio !== undefined && (!Number.isFinite(valRatio) || valRatio <= 0 || valRatio >= 1)) {
    throw new Error("valRatio 必须是 (0, 1) 之间的小数");
  }

  const records: DpoExportRecord[] = bundles.map((bundle) => ({
    pairId: bundle.pair.id,
    promptId: bundle.prompt.id,
    sourceProfile: bundle.prompt.sourceProfile,
    videoKey: bundle.prompt.videoKey,
    turnNo: bundle.prompt.turnNo,
    sample: buildDpoTrainingLine(bundle, options.systemPrompt),
  }));

  const profileDistribution: Record<string, number> = {};
  for (const rec of records) {
    profileDistribution[rec.sourceProfile] = (profileDistribution[rec.sourceProfile] ?? 0) + 1;
  }

  if (options.shuffle) {
    shuffleInPlace(records, rng);
  }

  if (valRatio === undefined || records.length === 0) {
    const trainVideos = new Set(records.map((r) => r.videoKey));
    return {
      train: records,
      val: [],
      totalPairs: records.length,
      trainVideoCount: trainVideos.size,
      valVideoCount: 0,
      profileDistribution,
    };
  }

  // Group split by videoKey to prevent cross-video leakage.
  const uniqueVideos = [...new Set(records.map((r) => r.videoKey))];
  shuffleInPlace(uniqueVideos, rng);
  const valVideoTarget = uniqueVideos.length <= 1 ? 0 : Math.max(1, Math.round(uniqueVideos.length * valRatio));
  const valVideoSet = new Set(uniqueVideos.slice(0, valVideoTarget));

  const train: DpoExportRecord[] = [];
  const val: DpoExportRecord[] = [];
  for (const rec of records) {
    if (valVideoSet.has(rec.videoKey)) val.push(rec);
    else train.push(rec);
  }

  return {
    train,
    val,
    totalPairs: records.length,
    trainVideoCount: new Set(train.map((r) => r.videoKey)).size,
    valVideoCount: new Set(val.map((r) => r.videoKey)).size,
    profileDistribution,
  };
}

export function formatDpoJsonl(records: readonly DpoExportRecord[]): string {
  if (records.length === 0) return "";
  return records.map((r) => JSON.stringify(r.sample)).join("\n") + "\n";
}

/**
 * Formats a blind human-calibration review Markdown report for Pilot DPO pairs.
 * Randomizes A/B order deterministically and hides judge decisions inside `<details>`.
 */
export function formatDpoReviewMarkdown(
  bundles: readonly DpoAcceptedPairBundle[],
  options: { judgeRunId: number; seed?: number } = { judgeRunId: 0 },
): string {
  const rng = createSeededRng(options.seed ?? 42);
  const lines: string[] = [
    `# DPO 人工盲评校准稿（Judge Run #${options.judgeRunId}）`,
    "",
    `- 样本数：**${bundles.length}**（已隐藏 Chosen/Rejected 标签，随机打乱 A/B 顺序）`,
    "- 盲评方法：先读题干与候选 A/B 正文，记下你的判断（`A > B` / `B > A` / `平局` / `都太差`），再展开下方折叠栏核对裁判结论。",
    "- 目标校准门槛：非平局一致率 **≥ 85%**，“都太差”误放率 **< 5%**。",
    "",
    "---",
    "",
  ];

  bundles.forEach((bundle, idx) => {
    const swap = rng() >= 0.5;
    const itemA = swap ? bundle.rejected : bundle.chosen;
    const itemB = swap ? bundle.chosen : bundle.rejected;
    const trueWinner = swap ? "B" : "A";

    lines.push(`## 样本 ${idx + 1}（Prompt #${bundle.prompt.id} | ${bundle.prompt.sourceProfile} | Turn ${bundle.prompt.turnNo}/${bundle.prompt.turnCount} | ${bundle.prompt.videoKey}）`);
    lines.push("");
    if (bundle.prompt.history.length > 0) {
      lines.push("**前序对话：**");
      for (const h of bundle.prompt.history) {
        lines.push(`- **${h.role}**：${h.content}`);
      }
      lines.push("");
    }
    lines.push(`**当前提问：** ${bundle.prompt.question}`);
    lines.push("");
    lines.push("### 候选 A（正文）");
    lines.push("");
    lines.push(itemA.answerText);
    lines.push("");
    lines.push("### 候选 B（正文）");
    lines.push("");
    lines.push(itemB.answerText);
    lines.push("");
    lines.push("<details>");
    lines.push("<summary>展开核对裁判结论</summary>");
    lines.push("");
    lines.push(`- **裁判判定胜者**：候选 **${trueWinner}**（Margin: \`${bundle.pair.margin}\`, 正反序一致: \`${bundle.pair.consistent}\`）`);
    lines.push(`- **裁判理由**：${bundle.pair.reason}`);
    if (bundle.chosenScreen && bundle.rejectedScreen) {
      lines.push(`- **Chosen 单点**：score=${bundle.chosenScreen.score}, hedging=${bundle.chosenScreen.hedging}, aiTone=${bundle.chosenScreen.aiTone}, thinkChars=${bundle.chosen.rules.thinkingCharCount}`);
      lines.push(`- **Rejected 单点**：score=${bundle.rejectedScreen.score}, hedging=${bundle.rejectedScreen.hedging}, aiTone=${bundle.rejectedScreen.aiTone}, thinkChars=${bundle.rejected.rules.thinkingCharCount}`);
    }
    lines.push("");
    lines.push("</details>");
    lines.push("");
    lines.push("---");
    lines.push("");
  });

  return lines.join("\n");
}
