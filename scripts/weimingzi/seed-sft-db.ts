/**
 * weimingzi_archive Release-specific SFT material seeder.
 *
 * Reads cleaned, usable documents from the standalone `data/weimingzi-corpus.sqlite`
 * (built from `chosenecho/weimingzi_archive` polished releases) and populates
 * `data/weimingzi-sft-cot.sqlite` (`materials` table).
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { DocKind } from "../../src/ingest/index.js";
import { parsePositiveInt, splitCsvOpt } from "../../src/shared/cli-helpers.js";
import { DEFAULT_MAIN_DB } from "../../src/shared/paths.js";
import { errorMessage } from "../../src/shared/schema.js";
import { DataMakerStore } from "../../src/sft/store/index.js";
import {
  DEFAULT_MAX_MULTIP_CHARS,
  DEFAULT_SEED_DOC_KINDS,
  prepareWeimingziMaterials,
  splitWeimingziMultiP,
  type PreparedWeimingziMaterial,
  type SplitMultiPResult,
} from "./prepare-materials.js";

export {
  DEFAULT_MAX_MULTIP_CHARS,
  DEFAULT_SEED_DOC_KINDS,
  splitWeimingziMultiP,
  type SplitMultiPResult,
};
export type PreparedSftMaterial = PreparedWeimingziMaterial;

export interface SeedWeimingziSftOptions {
  readonly corpusDbPath?: string;
  readonly sftDbPath?: string;
  readonly docKinds?: readonly DocKind[];
  readonly maxChars?: number;
  readonly dryRun?: boolean;
}

export interface SeedWeimingziSftResult {
  readonly corpusDb: string;
  readonly sftDb: string;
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
  readonly maxMaterialChars: number;
}

export function seedWeimingziSftDb(options: SeedWeimingziSftOptions = {}): SeedWeimingziSftResult {
  const sftDb = resolve(options.sftDbPath ?? DEFAULT_MAIN_DB);
  const dryRun = Boolean(options.dryRun);
  const batch = prepareWeimingziMaterials({
    corpusDbPath: options.corpusDbPath,
    docKinds: options.docKinds,
    maxChars: options.maxChars,
  });

  if (!dryRun) {
    const sftStore = new DataMakerStore(sftDb);
    try {
      sftStore.transaction(() => {
        for (const item of batch.materials) {
          sftStore.upsertMaterial({
            videoId: item.videoId,
            content: item.content,
            sourcePath: item.sourcePath,
          });
        }
      });
      const integrity = sftStore.checkIntegrity();
      if (!integrity.ok) {
        throw new Error(`SFT 数据库完整性校验失败：${JSON.stringify(integrity)}`);
      }
    } finally {
      sftStore.close();
    }
  }

  return {
    corpusDb: batch.corpusDb,
    sftDb,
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
    maxMaterialChars: batch.maxMaterialChars,
  };
}

const HELP = `weimingzi_archive 专用 SFT 材料入库脚本

用法：
  npx tsx scripts/weimingzi/seed-sft-db.ts [选项]

说明：
  从 weimingzi-corpus.sqlite 只读筛选 usable=1 的语料，对 r4+ 多 P 合集按
  ## Pxx 分节边界以 --max-chars 为上限贪心打包（过滤占位空节），写入
  data/weimingzi-sft-cot.sqlite 的 materials 表。

选项：
  --corpus-db FILE     来源独立语料底库（默认 data/weimingzi-corpus.sqlite）
  --db FILE            目标 SFT/CoT 库（默认 data/weimingzi-sft-cot.sqlite）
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

  const rawKinds = splitCsvOpt(values["doc-kinds"]);
  const result = seedWeimingziSftDb({
    corpusDbPath: values["corpus-db"],
    sftDbPath: values.db,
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
