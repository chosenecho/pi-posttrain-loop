/**
 * weimingzi_archive Release-specific CPT material seeder.
 *
 * Reads cleaned, usable documents from `data/weimingzi-corpus.sqlite`, packs r4+
 * multi-P compilations along `## Pxx` headings up to `--max-chars` (default 20,000),
 * and initializes/populates `data/weimingzi-cpt.sqlite` (`materials` table).
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CPT_SCHEMA_VERSION, CptStore } from "../../src/cpt/index.js";
import type { DocKind } from "../../src/ingest/index.js";
import { parsePositiveInt, splitCsvOpt } from "../../src/shared/cli-helpers.js";
import { DEFAULT_CPT_DB } from "../../src/shared/paths.js";
import { errorMessage } from "../../src/shared/schema.js";
import {
  DEFAULT_MAX_MULTIP_CHARS,
  prepareWeimingziMaterials,
} from "./prepare-materials.js";

export { CPT_SCHEMA_VERSION };

export interface SeedWeimingziCptOptions {
  readonly corpusDbPath?: string;
  readonly cptDbPath?: string;
  readonly docKinds?: readonly DocKind[];
  readonly maxChars?: number;
  readonly dryRun?: boolean;
}

export interface SeedWeimingziCptResult {
  readonly corpusDb: string;
  readonly cptDb: string;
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
  readonly totalChars: number;
  readonly maxMaterialChars: number;
}

export function seedWeimingziCptDb(options: SeedWeimingziCptOptions = {}): SeedWeimingziCptResult {
  const cptDb = resolve(options.cptDbPath ?? DEFAULT_CPT_DB);
  const dryRun = Boolean(options.dryRun);
  const batch = prepareWeimingziMaterials({
    corpusDbPath: options.corpusDbPath,
    docKinds: options.docKinds,
    maxChars: options.maxChars,
  });

  const totalChars = batch.materials.reduce((sum, item) => sum + item.content.length, 0);
  let insertedMaterials = 0;

  if (!dryRun) {
    const store = new CptStore(cptDb);
    try {
      const inserted = store.insertMaterials(batch.materials);
      insertedMaterials = inserted.inserted;
      const integrity = store.checkIntegrity();
      if (!integrity.ok) {
        throw new Error(
          `CPT 数据库完整性校验失败：${integrity.integrityCheck.join("; ") || "foreign_key_violation"}`,
        );
      }
    } finally {
      store.close();
    }
  }

  return {
    corpusDb: batch.corpusDb,
    cptDb,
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
    totalChars,
    maxMaterialChars: batch.maxMaterialChars,
  };
}

const HELP = `weimingzi_archive 专用 CPT 材料入库脚本

用法：
  npx tsx scripts/weimingzi/seed-cpt-db.ts [选项]

说明：
  从 weimingzi-corpus.sqlite 只读筛选 usable=1 的语料，对 r4+ 多 P 合集按
  ## Pxx 分节边界以 --max-chars 为上限贪心打包（过滤占位空节），写入
  data/weimingzi-cpt.sqlite 的 materials 表。

选项：
  --corpus-db FILE     来源独立语料底库（默认 data/weimingzi-corpus.sqlite）
  --db FILE            目标 CPT 库（默认 data/weimingzi-cpt.sqlite，--cpt-db 等效）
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
      "cpt-db": { type: "string" },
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
  if (values["cpt-db"] !== undefined && values.db !== undefined) {
    throw new Error("--cpt-db 与 --db 不能同时指定");
  }

  const rawKinds = splitCsvOpt(values["doc-kinds"]);
  const result = seedWeimingziCptDb({
    corpusDbPath: values["corpus-db"],
    cptDbPath: values["cpt-db"] ?? values.db,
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
