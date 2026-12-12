/**
 * weimingzi_archive Release-specific Eval source-material seeder.
 *
 * Reads cleaned, usable documents from `data/weimingzi-corpus.sqlite`, packs r4+
 * multi-P compilations along `## Pxx` headings up to `--max-chars` (default 20,000),
 * and populates `data/weimingzi-eval.sqlite` (`source_materials` table).
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { EvalStore } from "../../src/eval/store/index.js";
import type { DocKind } from "../../src/ingest/index.js";
import { parsePositiveInt, splitCsvOpt } from "../../src/shared/cli-helpers.js";
import { DEFAULT_EVAL_DB } from "../../src/shared/paths.js";
import { errorMessage } from "../../src/shared/schema.js";
import {
  DEFAULT_MAX_MULTIP_CHARS,
  prepareWeimingziMaterials,
} from "./prepare-materials.js";

export interface SeedWeimingziEvalOptions {
  readonly corpusDbPath?: string;
  readonly evalDbPath?: string;
  readonly docKinds?: readonly DocKind[];
  readonly maxChars?: number;
  readonly dryRun?: boolean;
}

export interface SeedWeimingziEvalResult {
  readonly corpusDb: string;
  readonly evalDb: string;
  readonly dryRun: boolean;
  readonly docKinds: DocKind[];
  readonly maxChars: number;
  readonly sourceDocs: number;
  readonly singlePDocs: number;
  readonly multiPDocs: number;
  readonly multiPKeptWhole: number;
  readonly multiPSplitDocs: number;
  readonly skippedPlaceholderParts: number;
  readonly totalMaterials: number;
  readonly insertedMaterials: number;
  readonly maxMaterialChars: number;
}

export function seedWeimingziEvalDb(options: SeedWeimingziEvalOptions = {}): SeedWeimingziEvalResult {
  const evalDb = resolve(options.evalDbPath ?? DEFAULT_EVAL_DB);
  const dryRun = Boolean(options.dryRun);
  const batch = prepareWeimingziMaterials({
    corpusDbPath: options.corpusDbPath,
    docKinds: options.docKinds,
    maxChars: options.maxChars,
  });

  let insertedMaterials = 0;
  if (!dryRun) {
    const evalStore = new EvalStore(evalDb);
    try {
      evalStore.transaction(() => {
        for (const item of batch.materials) {
          const res = evalStore.insertSourceMaterial({
            videoId: item.videoId,
            videoKey: item.videoKey,
            partCount: item.partCount,
            content: item.content,
            sourcePath: item.sourcePath,
          });
          if (res.created) insertedMaterials++;
        }
      });
    } finally {
      evalStore.close();
    }
  }

  return {
    corpusDb: batch.corpusDb,
    evalDb,
    dryRun,
    docKinds: batch.docKinds,
    maxChars: batch.maxChars,
    sourceDocs: batch.sourceDocs,
    singlePDocs: batch.singlePDocs,
    multiPDocs: batch.multiPDocs,
    multiPKeptWhole: batch.multiPKeptWhole,
    multiPSplitDocs: batch.multiPSplitDocs,
    skippedPlaceholderParts: batch.skippedPlaceholderParts,
    totalMaterials: batch.totalMaterials,
    insertedMaterials,
    maxMaterialChars: batch.maxMaterialChars,
  };
}

const HELP = `weimingzi_archive 专用 Eval 材料入库脚本

用法：
  npx tsx scripts/weimingzi/seed-eval-db.ts [选项]

说明：
  从 weimingzi-corpus.sqlite 只读筛选 usable=1 的语料，对 r4+ 多 P 合集按
  ## Pxx 分节边界以 --max-chars 为上限贪心打包（过滤占位空节），写入
  data/weimingzi-eval.sqlite 的 source_materials 表。

选项：
  --corpus-db FILE     来源独立语料底库（默认 data/weimingzi-corpus.sqlite）
  --eval-db FILE       目标评测库（默认 data/weimingzi-eval.sqlite，--db 等效）
  --doc-kinds LIST     纳入的 doc_kind（默认 lecture，可选 lecture,notice）
  --max-chars N        多 P 沿 ## Pxx 打包的字符上限（默认 ${DEFAULT_MAX_MULTIP_CHARS}）
  --dry-run            只读预览统计，不创建也不写入 SQLite
  -h, --help           显示帮助
`;

function main(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: {
      "corpus-db": { type: "string" },
      "eval-db": { type: "string" },
      db: { type: "string" },
      "doc-kinds": { type: "string" },
      "max-chars": { type: "string" },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    console.log(HELP);
    return;
  }
  if (values["eval-db"] !== undefined && values.db !== undefined) {
    throw new Error("--eval-db 与 --db 不能同时指定");
  }

  const rawKinds = splitCsvOpt(values["doc-kinds"]);
  const result = seedWeimingziEvalDb({
    corpusDbPath: values["corpus-db"],
    evalDbPath: values["eval-db"] ?? values.db,
    docKinds: rawKinds as DocKind[] | undefined,
    maxChars: parsePositiveInt(values["max-chars"], "--max-chars"),
    dryRun: values["dry-run"],
  });
  console.log(JSON.stringify(result, null, 2));
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isEntrypoint) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`错误：${errorMessage(error)}`);
    process.exitCode = 1;
  }
}
