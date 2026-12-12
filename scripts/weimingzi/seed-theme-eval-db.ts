/**
 * Theme-card Eval source-material seeder for `weimingzi`.
 *
 * Reads Markdown theme cards (`T*.md`) from `data/eval-themes/` and inserts them
 * into an isolated Eval SQLite database (`data/weimingzi-theme-eval.sqlite` by default)
 * as `source_materials` rows (`video_key = "theme:Txx"`), allowing the existing
 * `npm run eval -- weimingzi build|calibrate|freeze|evaluate|compare|inspect`
 * pipeline to run unchanged without touching SFT or CoT databases.
 */
import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { EvalStore } from "../../src/eval/store/index.js";
import { splitCsvOpt } from "../../src/shared/cli-helpers.js";
import { errorMessage } from "../../src/shared/schema.js";

export const DEFAULT_THEMES_DIR = "data/eval-themes";
export const DEFAULT_THEME_EVAL_DB = "data/weimingzi-theme-eval.sqlite";

const THEME_FILE_PATTERN = /^(T\d+)\.md$/i;

export interface SeedThemeEvalOptions {
  readonly themesDir?: string;
  readonly evalDbPath?: string;
  readonly themeIds?: readonly string[];
  readonly dryRun?: boolean;
}

export interface ThemeCardItem {
  readonly themeId: string;
  readonly videoId: string;
  readonly videoKey: string;
  readonly sourcePath: string;
  readonly chars: number;
  readonly content: string;
}

export interface SeedThemeEvalResult {
  readonly themesDir: string;
  readonly evalDb: string;
  readonly dryRun: boolean;
  readonly matchedThemes: string[];
  readonly totalCards: number;
  readonly insertedCards: number;
  readonly skippedExisting: number;
  readonly totalChars: number;
  readonly maxCardChars: number;
}

function normalizeThemeId(raw: string): string {
  const trimmed = raw.trim().toUpperCase();
  if (!/^T\d+$/.test(trimmed)) {
    throw new Error(`无效母题 ID "${raw}"（格式应如 T02、T09）`);
  }
  return trimmed;
}

function stripReferenceIndexSection(markdown: string): string {
  return markdown
    .replace(/\r?\n##\s*语料锚点索引[\s\S]*$/u, "")
    .trim();
}

export function loadThemeCards(themesDir: string, themeIds?: readonly string[]): ThemeCardItem[] {
  const absDir = resolve(themesDir);
  const filterSet =
    themeIds && themeIds.length > 0 ? new Set(themeIds.map(normalizeThemeId)) : null;

  const entries = readdirSync(absDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const match = THEME_FILE_PATTERN.exec(entry.name);
      if (!match) return null;
      const themeId = match[1]!.toUpperCase();
      return { themeId, fileName: entry.name };
    })
    .filter((item): item is { themeId: string; fileName: string } => item !== null)
    .sort((a, b) => a.themeId.localeCompare(b.themeId, "en", { numeric: true }));

  const filtered = filterSet ? entries.filter((e) => filterSet.has(e.themeId)) : entries;

  if (filterSet) {
    const found = new Set(filtered.map((e) => e.themeId));
    const missing = [...filterSet].filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new Error(`未找到以下母题卡文件：${missing.join(", ")}（目录：${absDir}）`);
    }
  }

  if (filtered.length === 0) {
    throw new Error(`目录中未找到任何母题卡（T*.md）：${absDir}`);
  }

  const cwd = process.cwd();
  return filtered.map(({ themeId, fileName }) => {
    const absPath = join(absDir, fileName);
    const rawContent = readFileSync(absPath, "utf8").replace(/^\uFEFF/, "").trim();
    const content = stripReferenceIndexSection(rawContent);
    if (!content) {
      throw new Error(`母题卡内容为空：${basename(absPath)}`);
    }
    const relPath = relative(cwd, absPath).replace(/\\/g, "/");
    return {
      themeId,
      videoId: `theme-${themeId}`,
      videoKey: `theme:${themeId}`,
      sourcePath: relPath,
      chars: content.length,
      content,
    };
  });
}

export function seedWeimingziThemeEvalDb(options: SeedThemeEvalOptions = {}): SeedThemeEvalResult {
  const themesDir = resolve(options.themesDir ?? DEFAULT_THEMES_DIR);
  const evalDb = resolve(options.evalDbPath ?? DEFAULT_THEME_EVAL_DB);
  const dryRun = Boolean(options.dryRun);
  const cards = loadThemeCards(themesDir, options.themeIds);

  let insertedCards = 0;
  if (!dryRun) {
    const evalStore = new EvalStore(evalDb);
    try {
      evalStore.transaction(() => {
        for (const card of cards) {
          const res = evalStore.insertSourceMaterial({
            videoId: card.videoId,
            videoKey: card.videoKey,
            partCount: 1,
            content: card.content,
            sourcePath: card.sourcePath,
          });
          if (res.created) insertedCards++;
        }
      });
    } finally {
      evalStore.close();
    }
  }

  const totalChars = cards.reduce((sum, c) => sum + c.chars, 0);
  const maxCardChars = cards.reduce((max, c) => Math.max(max, c.chars), 0);

  return {
    themesDir,
    evalDb,
    dryRun,
    matchedThemes: cards.map((c) => c.themeId),
    totalCards: cards.length,
    insertedCards,
    skippedExisting: dryRun ? 0 : cards.length - insertedCards,
    totalChars,
    maxCardChars,
  };
}

const HELP = `weimingzi 母题驱动 Eval 材料入库脚本

用法：
  npx tsx scripts/weimingzi/seed-theme-eval-db.ts [选项]

说明：
  读取 data/eval-themes/ 下的母题卡（T*.md），以 video_key="theme:Txx" 写入
  独立评测库 data/weimingzi-theme-eval.sqlite 的 source_materials 表。
  随后可直接复用 npm run eval -- weimingzi build|calibrate|freeze|evaluate|compare|inspect
  （附加 --eval-db data/weimingzi-theme-eval.sqlite）。

选项：
  --themes-dir DIR     母题卡目录（默认 ${DEFAULT_THEMES_DIR}）
  --eval-db FILE       目标评测库（默认 ${DEFAULT_THEME_EVAL_DB}，--db 等效）
  --themes LIST        仅入库指定母题 ID（逗号分隔，如 T02,T09,T18）
  --dry-run            只读预览统计，不创建也不写入 SQLite
  -h, --help           显示帮助
`;

function main(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: {
      "themes-dir": { type: "string" },
      "eval-db": { type: "string" },
      db: { type: "string" },
      themes: { type: "string" },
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

  const result = seedWeimingziThemeEvalDb({
    themesDir: values["themes-dir"],
    evalDbPath: values["eval-db"] ?? values.db,
    themeIds: splitCsvOpt(values.themes),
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
