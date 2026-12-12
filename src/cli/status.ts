import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { getCotStatus } from "../cot/workflows.js";
import { CptStore, type CptStatusSummary } from "../cpt/index.js";
import { getDpoStatus } from "../dpo/workflows.js";
import { listEvalSuitesWorkflow } from "../eval/workflows.js";
import { getWeimingziCorpusStatusWorkflow } from "../ingest/workflows.js";
import {
  DEFAULT_CPT_DB,
  DEFAULT_DPO_DB,
  DEFAULT_EVAL_DB,
  DEFAULT_MAIN_DB,
  DEFAULT_TEXTBOOK_DB,
  DEFAULT_WEIMINGZI_CORPUS_DB,
} from "../shared/paths.js";
import { ALL_SFT_PROFILES } from "../shared/types.js";
import { getSftStatus } from "../sft/workflows.js";
import { getTextbookStatus } from "../textbook/workflows.js";

export interface UnifiedStatusReport {
  corpusDb: {
    path: string;
    exists: boolean;
    sizeBytes: number;
    totalDocuments?: number;
    keptDocuments?: number;
    dedupedDocuments?: number;
    totalClusters?: number;
    latestReleaseTag?: string | null;
    cleaning?: {
      cleanedDocs: number;
      uncleanedDocs: number;
      usableDocs: number;
      excludedDocs: number;
      byDocKind: Record<string, number>;
    } | null;
  };
  mainDb: {
    path: string;
    exists: boolean;
    sizeBytes: number;
    totalMaterials?: number;
    processedByProfile?: Record<string, { processedMaterials: number; unprocessedMaterials: number }>;
    unjudgedQuestions?: number;
    cot?: { totalTurns: number; passedTurns: number; missingTurns: number };
  };
  cptDb: {
    path: string;
    exists: boolean;
    sizeBytes: number;
    schemaVersion?: string | null;
    totalMaterials?: number;
    totalVideos?: number;
    totalClusters?: number;
    totalChars?: number;
    summary?: CptStatusSummary;
  };
  dpoDb: {
    path: string;
    exists: boolean;
    sizeBytes: number;
    totalPrompts?: number;
    totalVideos?: number;
    sampleRuns?: number;
    acceptedPairs?: number;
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
  corpusDbPath?: string;
  dbPath?: string;
  cptDbPath?: string;
  dpoDbPath?: string;
  evalDbPath?: string;
  textbookDbPath?: string;
} = {}): Promise<UnifiedStatusReport> {
  const corpusDbPath = resolve(options.corpusDbPath ?? DEFAULT_WEIMINGZI_CORPUS_DB);
  const mainDbPath = resolve(options.dbPath ?? DEFAULT_MAIN_DB);
  const cptDbPath = resolve(options.cptDbPath ?? DEFAULT_CPT_DB);
  const dpoDbPath = resolve(options.dpoDbPath ?? DEFAULT_DPO_DB);
  const evalDbPath = resolve(options.evalDbPath ?? DEFAULT_EVAL_DB);
  const textbookDbPath = resolve(options.textbookDbPath ?? DEFAULT_TEXTBOOK_DB);

  const report: UnifiedStatusReport = {
    corpusDb: fileInfo(corpusDbPath),
    mainDb: fileInfo(mainDbPath),
    cptDb: fileInfo(cptDbPath),
    dpoDb: fileInfo(dpoDbPath),
    evalDb: fileInfo(evalDbPath),
    textbookDb: fileInfo(textbookDbPath),
  };

  if (report.corpusDb.exists) {
    const corpus = getWeimingziCorpusStatusWorkflow({ corpusDbPath });
    if (corpus.exists) {
      report.corpusDb.totalDocuments = corpus.totalDocuments;
      report.corpusDb.keptDocuments = corpus.keptDocuments;
      report.corpusDb.dedupedDocuments = corpus.dedupedDocuments;
      report.corpusDb.totalClusters = corpus.totalClusters;
      report.corpusDb.latestReleaseTag = corpus.latestRun?.sourceTag ?? null;
      report.corpusDb.cleaning = corpus.cleaning
        ? {
            cleanedDocs: corpus.cleaning.cleanedDocs,
            uncleanedDocs: corpus.cleaning.uncleanedDocs,
            usableDocs: corpus.cleaning.usableDocs,
            excludedDocs: corpus.cleaning.excludedDocs,
            byDocKind: corpus.cleaning.byDocKind,
          }
        : null;
    }
  }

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

  if (report.cptDb.exists) {
    const cptStore = new CptStore(cptDbPath, { readOnly: true });
    try {
      const summary = cptStore.getSummary();
      report.cptDb.schemaVersion = summary.schemaVersion;
      report.cptDb.totalMaterials = summary.totalMaterials;
      report.cptDb.totalVideos = summary.totalVideos;
      report.cptDb.totalClusters = summary.totalClusters;
      report.cptDb.totalChars = summary.totalChars;
      report.cptDb.summary = summary;
    } catch {
      // Ignore if CPT schema is absent or being initialized.
    } finally {
      cptStore.close();
    }
  }

  if (report.dpoDb.exists) {
    try {
      const dpo = getDpoStatus({ dbPath: dpoDbPath });
      if (dpo.summary) {
        report.dpoDb.totalPrompts = dpo.summary.totalPrompts;
        report.dpoDb.totalVideos = dpo.summary.totalVideos;
        report.dpoDb.sampleRuns = dpo.summary.sampleRuns.length;
        report.dpoDb.acceptedPairs = dpo.summary.judgeRuns[0]?.acceptedPairs ?? 0;
      }
    } catch {
      // Ignore if DPO schema is absent or being initialized.
    }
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
      report.textbookDb.passedTasks = textbook.profiles.reduce((total, profile) => total + profile.passed, textbook.completedTasks);
      report.textbookDb.totalTasks = textbook.profiles.reduce((total, profile) => total + profile.total, textbook.totalTasks);
    } catch {
      // Ignore if textbook schema is absent or being initialized.
    }
  }

  return report;
}

export function formatUnifiedStatus(report: UnifiedStatusReport): string {
  const lines: string[] = ["pi-posttrain-loop 全局状态（只读）", ""];

  lines.push(
    `[1] weimingzi 独立语料底库 weimingzi-corpus.sqlite：${report.corpusDb.exists ? `就绪 (${formatBytes(report.corpusDb.sizeBytes)})` : "尚未初始化"}`,
  );
  if (report.corpusDb.exists && report.corpusDb.totalDocuments !== undefined) {
    const tagNote = report.corpusDb.latestReleaseTag ? ` | 来源：${report.corpusDb.latestReleaseTag}` : "";
    lines.push(
      `  - 总文稿：${report.corpusDb.totalDocuments}（去重保留 ${report.corpusDb.keptDocuments ?? 0}，标记重复 ${report.corpusDb.dedupedDocuments ?? 0}）| 独立簇：${report.corpusDb.totalClusters ?? 0}${tagNote}`,
    );
    if (report.corpusDb.cleaning) {
      const c = report.corpusDb.cleaning;
      const kinds = c.byDocKind;
      const uncleanedNote = c.uncleanedDocs > 0 ? ` | 待清洗 ${c.uncleanedDocs}` : "";
      lines.push(
        `  - 清洗标注：可用 ${c.usableDocs} | 排除 ${c.excludedDocs}${uncleanedNote}（lecture:${kinds.lecture ?? 0}, notice:${kinds.notice ?? 0}, music:${kinds.music ?? 0}, invalid:${kinds.invalid ?? 0}）`,
      );
    } else {
      lines.push("  - 清洗标注：尚未执行（可运行 npm run ingest -- weimingzi clean）");
    }
  }

  lines.push("");
  lines.push(
    `[2] weimingzi SFT/CoT 库 weimingzi-sft-cot.sqlite：${report.mainDb.exists ? `就绪 (${formatBytes(report.mainDb.sizeBytes)})` : "尚未初始化"}`,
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
    `[3] weimingzi CPT 库 weimingzi-cpt.sqlite：${report.cptDb.exists ? `就绪 (${formatBytes(report.cptDb.sizeBytes)})` : "尚未初始化"}`,
  );
  if (report.cptDb.exists && report.cptDb.totalMaterials !== undefined) {
    const verNote = report.cptDb.schemaVersion ? ` | schema v${report.cptDb.schemaVersion}` : "";
    lines.push(
      `  - 已入库材料数：${report.cptDb.totalMaterials}（独立视频 ${report.cptDb.totalVideos ?? 0}，独立簇 ${report.cptDb.totalClusters ?? 0}）| 总字符数：${(report.cptDb.totalChars ?? 0).toLocaleString("en-US")}${verNote}`,
    );
    if (report.cptDb.summary) {
      const s = report.cptDb.summary;
      lines.push(
        `  - 分层标注：已分层 ${s.tieredMaterials}（A:${s.byTier.A} / B:${s.byTier.B} / drop:${s.byTier.drop}）| 待分层 ${s.untieredMaterials}`,
      );
      lines.push(
        `  - 改写与综述：v0 ${s.rewritesByView.v0_source.passed}/${s.rewritesByView.v0_source.total} | v1 ${s.rewritesByView.v1_essay.passed}/${s.rewritesByView.v1_essay.total} | v2 ${s.rewritesByView.v2_notes.passed}/${s.rewritesByView.v2_notes.total} | 综述 ${s.syntheses.passed}/${s.syntheses.total} | 导出记录 ${s.exportRuns}`,
      );
    }
  }

  lines.push("");
  lines.push(
    `[4] weimingzi DPO 库 weimingzi-dpo.sqlite：${report.dpoDb.exists ? `就绪 (${formatBytes(report.dpoDb.sizeBytes)})` : "尚未初始化"}`,
  );
  if (report.dpoDb.exists && report.dpoDb.totalPrompts !== undefined) {
    lines.push(
      `  - 已入库题目：${report.dpoDb.totalPrompts}（独立视频 ${report.dpoDb.totalVideos ?? 0}）| 采样运行：${report.dpoDb.sampleRuns ?? 0} | 最新通过偏好对：${report.dpoDb.acceptedPairs ?? 0}`,
    );
  }

  lines.push("");
  lines.push(
    `[5] weimingzi 评测库 weimingzi-eval.sqlite：${report.evalDb.exists ? `就绪 (${formatBytes(report.evalDb.sizeBytes)})` : "尚未初始化"}`,
  );
  if (report.evalDb.exists) {
    const suiteText = report.evalDb.suites && report.evalDb.suites.length > 0 ? report.evalDb.suites.join(", ") : "无";
    lines.push(
      `  - 评测语料源：${report.evalDb.sources ?? 0} | 冻结套卷：${suiteText} | 评测记录：${report.evalDb.recentEvalRuns ?? 0}`,
    );
  }

  lines.push("");
  lines.push(
    `[6] textbook 教材库 textbook.sqlite：${report.textbookDb.exists ? `就绪 (${formatBytes(report.textbookDb.sizeBytes)})` : "未启用"}`,
  );
  if (report.textbookDb.exists && report.textbookDb.books !== undefined) {
    lines.push(
      `  - 教材书目：${report.textbookDb.books} | 通过任务：${report.textbookDb.passedTasks ?? 0} / ${report.textbookDb.totalTasks ?? 0}`,
    );
  }

  lines.push("");
  lines.push(
    "流程入口：npm run ingest -- <weimingzi|textbook> ... | npm run cpt -- <weimingzi|textbook> ... | npm run sft -- <weimingzi|textbook> ... | npm run cot -- <weimingzi|textbook> ... | npm run dpo -- <weimingzi|textbook> ... | npm run eval -- <weimingzi|textbook> ...",
  );
  return lines.join("\n");
}

export async function runStatusCli(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      json: { type: "boolean", default: false },
      "corpus-db": { type: "string" },
      db: { type: "string" },
      "cpt-db": { type: "string" },
      "dpo-db": { type: "string" },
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
    corpusDbPath: values["corpus-db"],
    dbPath: values.db,
    cptDbPath: values["cpt-db"],
    dpoDbPath: values["dpo-db"],
    evalDbPath: values["eval-db"],
    textbookDbPath: values["textbook-db"],
  });
  console.log(values.json ? JSON.stringify(report, null, 2) : formatUnifiedStatus(report));
}
