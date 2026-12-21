import { resolve } from "node:path";
import { writeOutputFile } from "../shared/cli-helpers.js";
import { protectedDatabaseFiles, resolveAndValidateOutputPlan } from "../shared/output-plan.js";
import { DEFAULT_CPT_DB } from "../shared/paths.js";
import { nonEmpty } from "../shared/schema.js";
import {
  CptStore,
  type CptArtifactStatus,
  type CptRewriteReviewRow,
  type CptRewriteView,
} from "./store/index.js";
import { ensureDbExists } from "./workflow-helpers.js";

export function formatCptReviewMarkdown(
  rows: readonly CptRewriteReviewRow[],
  options: { title?: string } = {},
): string {
  const lines: string[] = [
    `# ${options.title ?? "CPT 改写人工审阅稿"}`,
    "",
    `- 样本总数：${rows.length}`,
    "",
  ];

  rows.forEach((row, index) => {
    const { rewrite, material, tier, series } = row;
    let ruleMeta: Record<string, unknown> = {};
    try {
      ruleMeta = JSON.parse(rewrite.rule_checks_json) as Record<string, unknown>;
    } catch {
      ruleMeta = {};
    }
    const ratio =
      typeof ruleMeta.compressionRatio === "number"
        ? `${(ruleMeta.compressionRatio * 100).toFixed(1)}%`
        : `${((rewrite.char_count / Math.max(1, material.char_count)) * 100).toFixed(1)}%`;
    const windows = typeof ruleMeta.windowCount === "number" ? ruleMeta.windowCount : 1;

    lines.push(`---`);
    lines.push("");
    lines.push(`## [${index + 1}] ${material.title}`);
    lines.push("");
    lines.push(
      `- **meta**: \`rewrite_id=${rewrite.id}\` | \`view=${rewrite.view}\` | \`status=${rewrite.status}\` | \`tier=${tier ?? "-"}\` | \`series=${series ?? "-"}\` | \`video_id=${material.video_id}\` | \`cluster_id=${material.cluster_id}\``,
    );
    lines.push(
      `- **metrics**: 原文 ${material.char_count.toLocaleString("en-US")} 字 → 产出 ${rewrite.char_count.toLocaleString("en-US")} 字（压缩比 ${ratio}，分段数 ${windows}，attempt #${rewrite.attempt_no}）`,
    );
    if (rewrite.judge_verdict || rewrite.judge_feedback) {
      lines.push(
        `- **judge**: \`${rewrite.judge_verdict ?? "none"}\` ${rewrite.judge_feedback ? `— ${rewrite.judge_feedback}` : ""}`,
      );
    }
    lines.push("");
    lines.push(rewrite.content);
    lines.push("");
  });

  return lines.join("\n");
}

export interface CptReviewWorkflowOptions {
  readonly dbPath?: string;
  readonly tierCombo?: string;
  readonly combo?: string;
  readonly views?: readonly CptRewriteView[];
  readonly statuses?: readonly CptArtifactStatus[];
  readonly limit?: number;
  readonly outPath?: string;
}

export interface CptReviewWorkflowResult {
  readonly db: string;
  readonly outPath: string;
  readonly count: number;
}

export async function runCptReviewWorkflow(
  options: CptReviewWorkflowOptions = {},
): Promise<CptReviewWorkflowResult> {
  const dbPath = resolve(options.dbPath ?? DEFAULT_CPT_DB);
  ensureDbExists(dbPath);
  const outPath = nonEmpty(options.outPath ?? "output/cpt/reviews/pilot-review.md", "--out");
  resolveAndValidateOutputPlan({ outPath }, protectedDatabaseFiles(dbPath));

  const store = new CptStore(dbPath, { readOnly: true });
  let rows: CptRewriteReviewRow[];
  try {
    rows = store.listRewritesForReview({
      tierCombo: options.tierCombo,
      combo: options.combo,
      views: options.views,
      statuses: options.statuses ?? ["pass"],
      limit: options.limit ?? 20,
    });
  } finally {
    store.close();
  }

  const md = formatCptReviewMarkdown(rows);
  const resolvedOut = await writeOutputFile(outPath, md);
  return { db: dbPath, outPath: resolvedOut, count: rows.length };
}

export function formatCptSynthesisReviewMarkdown(
  entries: ReadonlyArray<{
    readonly synthesisId: number;
    readonly topicKey: string;
    readonly topicTitle: string;
    readonly status: CptArtifactStatus;
    readonly sourceTitles: readonly string[];
    readonly content: string;
    readonly judgeVerdict: string | null;
  }>,
  options: { title?: string } = {},
): string {
  const lines: string[] = [
    `# ${options.title ?? "CPT 跨篇主题综述盲审稿（v3_synthesis）"}`,
    "",
    `- 综述总数：${entries.length}`,
    "",
  ];
  entries.forEach((entry, idx) => {
    lines.push("---", "");
    lines.push(`## [${idx + 1}] ${entry.topicTitle} (\`${entry.topicKey}\`)`);
    lines.push("");
    lines.push(`- **meta**: \`synthesis_id=${entry.synthesisId}\` | \`status=${entry.status}\` | \`judge=${entry.judgeVerdict ?? "n/a"}\` | \`chars=${entry.content.length}\``);
    lines.push(`- **sources (${entry.sourceTitles.length})**: ${entry.sourceTitles.join(" / ")}`);
    lines.push("");
    lines.push(entry.content);
    lines.push("");
  });
  return lines.join("\n");
}
