import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { getCotStatus } from "../cot/workflows.js";
import { listEvalSuitesWorkflow } from "../eval/workflows.js";
import {
  DEFAULT_EVAL_DB,
  DEFAULT_MAIN_DB,
  DEFAULT_TEXTBOOK_DB,
} from "../shared/paths.js";
import { ALL_SFT_PROFILES } from "../shared/types.js";
import { getSftStatus } from "../sft/workflows.js";
import { getTextbookStatus } from "../textbook/workflows.js";

export interface UnifiedStatusReport {
  mainDb: {
    path: string;
    exists: boolean;
    sizeBytes: number;
    totalMaterials?: number;
    processedByProfile?: Record<string, { processedMaterials: number; unprocessedMaterials: number }>;
    unjudgedQuestions?: number;
    cot?: { totalTurns: number; passedTurns: number; missingTurns: number };
  };
  evalDb: {
    path: string;
    exists: boolean;
    sizeBytes: number;
    sources?: number;
    suites?: string[];
    recentEvalRuns?: number;
  };
  textbookDb: {
    path: string;
    exists: boolean;
    sizeBytes: number;
    books?: number;
    passedTasks?: number;
    totalTasks?: number;
  };
}

function fileInfo(path: string): { path: string; exists: boolean; sizeBytes: number } {
  if (!existsSync(path)) return { path, exists: false, sizeBytes: 0 };
  return { path, exists: true, sizeBytes: statSync(path).size };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export async function getUnifiedStatus(options: {
  dbPath?: string;
  evalDbPath?: string;
  textbookDbPath?: string;
} = {}): Promise<UnifiedStatusReport> {
  const mainDbPath = resolve(options.dbPath ?? DEFAULT_MAIN_DB);
  const evalDbPath = resolve(options.evalDbPath ?? DEFAULT_EVAL_DB);
  const textbookDbPath = resolve(options.textbookDbPath ?? DEFAULT_TEXTBOOK_DB);

  const report: UnifiedStatusReport = {
    mainDb: fileInfo(mainDbPath),
    evalDb: fileInfo(evalDbPath),
    textbookDb: fileInfo(textbookDbPath),
  };

  if (report.mainDb.exists) {
    const sft = await getSftStatus({ dbPath: mainDbPath });
    report.mainDb.totalMaterials = sft.totalMaterials;
    report.mainDb.processedByProfile = sft.processedByProfile;
    report.mainDb.unjudgedQuestions = sft.unjudgedQuestionsForMaxTurns;
    const cot = getCotStatus({ dbPath: mainDbPath });
    report.mainDb.cot = {
      totalTurns: cot.candidateTurns,
      passedTurns: Math.max(0, cot.candidateTurns - cot.missingTurns),
      missingTurns: cot.missingTurns,
    };
  }

  if (report.evalDb.exists) {
    const suites = listEvalSuitesWorkflow({ evalDbPath });
    report.evalDb.sources = suites.sourceMaterials;
    report.evalDb.suites = suites.suites.map((s) => `${s.name}(${s.itemCount}题)`);
    report.evalDb.recentEvalRuns = suites.recentEvalRuns.length;
  }

  if (report.textbookDb.exists) {
    try {
      const textbook = getTextbookStatus({ dbPath: textbookDbPath });
      report.textbookDb.books = textbook.activeBooks;
      report.textbookDb.passedTasks = textbook.completedTasks;
      report.textbookDb.totalTasks = textbook.totalTasks;
    } catch {
      // Ignore if textbook schema is absent or being initialized.
    }
  }

  return report;
}

export function formatUnifiedStatus(report: UnifiedStatusReport): string {
  const lines: string[] = ["pi-posttrain-loop 全局状态（只读）", ""];

  lines.push(
    `[1] weimingzi SFT/CoT 库 weimingzi-sft-cot.sqlite：${report.mainDb.exists ? `就绪 (${formatBytes(report.mainDb.sizeBytes)})` : "尚未初始化"}`,
  );
  if (report.mainDb.processedByProfile) {
    lines.push(`  - 已入库材料数：${report.mainDb.totalMaterials ?? 0}`);
    const profileParts = ALL_SFT_PROFILES.map((p) => {
      const stat = report.mainDb.processedByProfile![p];
      return `${p}:${stat?.processedMaterials ?? 0}`;
    });
    lines.push(`  - SFT 已处理材料：${profileParts.join("  ")}`);
    lines.push(`  - 待质检问题数：${report.mainDb.unjudgedQuestions ?? 0}`);
  }
  if (report.mainDb.cot) {
    const c = report.mainDb.cot;
    lines.push(`  - CoT 脱稿补写：已通过 ${c.passedTurns} / 共 ${c.totalTurns} 轮（待补写 ${c.missingTurns} 轮）`);
  }

  lines.push("");
  lines.push(
    `[2] weimingzi 评测库 weimingzi-eval.sqlite：${report.evalDb.exists ? `就绪 (${formatBytes(report.evalDb.sizeBytes)})` : "尚未初始化"}`,
  );
  if (report.evalDb.exists) {
    const suiteText = report.evalDb.suites && report.evalDb.suites.length > 0 ? report.evalDb.suites.join(", ") : "无";
    lines.push(
      `  - test 语料源：${report.evalDb.sources ?? 0} | 冻结套卷：${suiteText} | 评测记录：${report.evalDb.recentEvalRuns ?? 0}`,
    );
  }

  lines.push("");
  lines.push(
    `[3] textbook 教材库 textbook.sqlite：${report.textbookDb.exists ? `就绪 (${formatBytes(report.textbookDb.sizeBytes)})` : "未启用"}`,
  );
  if (report.textbookDb.exists && report.textbookDb.books !== undefined) {
    lines.push(
      `  - 教材书目：${report.textbookDb.books} | 通过任务：${report.textbookDb.passedTasks ?? 0} / ${report.textbookDb.totalTasks ?? 0}`,
    );
  }

  lines.push("");
  lines.push(
    "流程入口：npm run sft -- <weimingzi|textbook> ... | npm run cot -- <weimingzi|textbook> ... | npm run eval -- <weimingzi|textbook> ...",
  );
  return lines.join("\n");
}

export async function runStatusCli(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      json: { type: "boolean", default: false },
      db: { type: "string" },
      "eval-db": { type: "string" },
      "textbook-db": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    console.log("用法：npm run status [-- --json]");
    return;
  }

  const report = await getUnifiedStatus({
    dbPath: values.db,
    evalDbPath: values["eval-db"],
    textbookDbPath: values["textbook-db"],
  });
  console.log(values.json ? JSON.stringify(report, null, 2) : formatUnifiedStatus(report));
}
