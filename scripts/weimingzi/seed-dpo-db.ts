/**
 * weimingzi DPO prompt seeder.
 *
 * Reads approved, tool-free turns from either SFT database
 * (read-only) and seeds `data/weimingzi-dpo.sqlite` (`dpo_prompts` table)
 * while preserving pure SQLite domain boundaries at runtime.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseProfileFilter, type ProfileFilter } from "../../src/cot/checks.js";
import { CotStore } from "../../src/cot/store.js";
import { DPO_SCHEMA_VERSION, DpoStore, type DpoPromptInput } from "../../src/dpo/index.js";
import { parseIdList, parsePositiveInt, splitCsvOpt } from "../../src/shared/cli-helpers.js";
import { DEFAULT_DPO_DB, DEFAULT_MAIN_DB } from "../../src/shared/paths.js";
import { protectedDatabaseFiles, protectedSftFiles, resolveAndValidateOutputPlan } from "../../src/shared/output-plan.js";
import { errorMessage } from "../../src/shared/schema.js";
import { createSeededRng, shuffleInPlace } from "../../src/shared/utils.js";

export { DPO_SCHEMA_VERSION };

export interface SeedWeimingziDpoOptions {
  readonly mainDbPath?: string;
  readonly runIds?: number[];
  readonly dpoDbPath?: string;
  readonly profile?: ProfileFilter;
  readonly profiles?: readonly string[];
  readonly minTurns?: number;
  readonly maxTurns?: number;
  readonly limit?: number;
  readonly seed?: number;
  readonly maxPerVideo?: number;
  readonly excludeVideos?: readonly string[];
  readonly maxMaterialExcerptChars?: number;
  readonly dryRun?: boolean;
}

export interface SeedWeimingziDpoResult {
  readonly mainDb: string;
  readonly dpoDb: string;
  readonly dryRun: boolean;
  readonly totalCandidates: number;
  readonly skippedWithTools: number;
  readonly skippedExcludedVideos: number;
  readonly selectedPrompts: number;
  readonly insertedPrompts: number;
  readonly skippedExisting: number;
  readonly uniqueVideos: number;
  readonly byProfile: Record<string, number>;
}

function loadMaterialExcerpts(mainDbPath: string, materialIds: readonly number[], maxChars: number): Map<number, string> {
  const map = new Map<number, string>();
  if (materialIds.length === 0) return map;
  const uniqueIds = [...new Set(materialIds)];
  const db = new DatabaseSync(mainDbPath, { readOnly: true });
  try {
    const production = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outcomes'").get();
    const stmt = db.prepare(production
      ? "SELECT rowid AS id, text AS content FROM sources WHERE rowid = ?"
      : "SELECT id, content FROM materials WHERE id = ?");
    for (const id of uniqueIds) {
      const row = stmt.get(id) as { id?: number; content?: string } | undefined;
      if (row && typeof row.content === "string") {
        const trimmed = row.content.trim();
        map.set(id, trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed);
      }
    }
  } finally {
    db.close();
  }
  return map;
}

export function seedWeimingziDpoDb(options: SeedWeimingziDpoOptions = {}): SeedWeimingziDpoResult {
  const mainDb = resolve(options.mainDbPath ?? DEFAULT_MAIN_DB);
  const dpoDb = resolve(options.dpoDbPath ?? DEFAULT_DPO_DB);
  if (!existsSync(mainDb)) {
    throw new Error(`未找到 SFT/CoT 数据库：${mainDb}`);
  }
  // SQLite can write its journal or WAL as soon as we open the destination.
  const sourceFiles = protectedSftFiles(mainDb);
  const targets = new Set([dpoDb]);
  if (existsSync(dpoDb)) targets.add(realpathSync(dpoDb));
  for (const target of targets) {
    const [db, wal, shm, journal] = protectedDatabaseFiles(target);
    resolveAndValidateOutputPlan({ db, wal, shm, journal }, sourceFiles);
  }

  const dryRun = Boolean(options.dryRun);
  const maxMaterialExcerptChars = options.maxMaterialExcerptChars ?? 1200;
  const excludeVideoSet = new Set((options.excludeVideos ?? []).map((v) => v.trim()).filter(Boolean));
  const allowedProfiles =
    options.profiles && options.profiles.length > 0
      ? new Set(options.profiles.map((p) => p.trim().toLowerCase()).filter(Boolean))
      : null;

  const cotStore = new CotStore(mainDb, { readOnly: true });
  let candidates;
  try {
    candidates = cotStore.queryCandidateTurns({
      allFormal: options.runIds === undefined,
      runIds: options.runIds,
      profile: options.profile ?? "all",
      minTurns: options.minTurns,
      maxTurns: options.maxTurns,
      dedup: "latest",
    });
  } finally {
    cotStore.close();
  }

  let skippedWithTools = 0;
  let skippedExcludedVideos = 0;
  const filtered = candidates.filter((c) => {
    if (c.toolSteps && c.toolSteps.length > 0) {
      skippedWithTools++;
      return false;
    }
    if (excludeVideoSet.has(c.videoKey) || excludeVideoSet.has(c.videoId)) {
      skippedExcludedVideos++;
      return false;
    }
    if (allowedProfiles && !allowedProfiles.has(c.sourceProfile)) {
      return false;
    }
    return true;
  });

  const rng = createSeededRng(options.seed ?? 42);
  const shuffled = shuffleInPlace([...filtered], rng);

  // Optional cap per videoKey for diversity.
  const perVideoCount = new Map<string, number>();
  const capped = shuffled.filter((c) => {
    if (options.maxPerVideo === undefined) return true;
    const count = perVideoCount.get(c.videoKey) ?? 0;
    if (count >= options.maxPerVideo) return false;
    perVideoCount.set(c.videoKey, count + 1);
    return true;
  });

  const selected = options.limit !== undefined ? capped.slice(0, options.limit) : capped;
  const excerpts = loadMaterialExcerpts(
    mainDb,
    selected.map((s) => s.materialId),
    maxMaterialExcerptChars,
  );

  const inputs: DpoPromptInput[] = selected.map((c) => ({
    sourceAttemptId: c.attemptId,
    sourceResultId: c.resultId,
    sourceRunId: c.sourceRunId,
    sourceProfile: c.sourceProfile,
    videoId: c.videoId,
    videoKey: c.videoKey,
    turnNo: c.turnNo,
    turnCount: c.turnCount,
    history: c.history,
    question: c.question,
    materialExcerpt: excerpts.get(c.materialId) ?? "",
    goldAnswer: c.answer,
  }));

  const byProfile: Record<string, number> = {};
  for (const item of inputs) {
    byProfile[item.sourceProfile] = (byProfile[item.sourceProfile] ?? 0) + 1;
  }

  let insertedPrompts = 0;
  let skippedExisting = 0;

  if (!dryRun) {
    const store = new DpoStore(dpoDb);
    try {
      const res = store.insertPrompts(inputs);
      insertedPrompts = res.inserted;
      skippedExisting = res.skipped;
      const integrity = store.checkIntegrity();
      if (!integrity.ok) {
        throw new Error(`DPO 数据库完整性校验失败：${integrity.integrityCheck.join("; ")}`);
      }
    } finally {
      store.close();
    }
  }

  return {
    mainDb,
    dpoDb,
    dryRun,
    totalCandidates: candidates.length,
    skippedWithTools,
    skippedExcludedVideos,
    selectedPrompts: inputs.length,
    insertedPrompts,
    skippedExisting,
    uniqueVideos: new Set(inputs.map((i) => i.videoKey)).size,
    byProfile,
  };
}

const HELP = `weimingzi DPO 题库入库脚本（从 weimingzi-sft-cot.sqlite 只读同步）

用法：
  npx tsx scripts/weimingzi/seed-dpo-db.ts [选项]

选项：
  --runs <ids>                 选择 SFT 来源批次，逗号分隔
  --main-db <path>             源 SFT/CoT SQLite（默认 data/weimingzi-sft-cot.sqlite）
  --dpo-db <path>              目标 DPO SQLite（默认 data/weimingzi-dpo.sqlite）
  --profiles <csv>             按档位筛选（如 trap,medium,short,long）
  --limit <n>                  最多入库题数（如 Pilot 用 30，正式用 1500）
  --max-per-video <n>          每个视频最多抽取轮次（提升覆盖面）
  --seed <n>                   抽样随机种子（默认 42）
  --exclude-videos <csv>       排除指定 videoKey（如 eval holdout）
  --exclude-videos-file <path> 从文件按行读取要排除的 videoKey
  --dry-run                    仅预览统计，不写入 SQLite
  -h, --help                   显示帮助
`;

function main(): void {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    allowPositionals: false,
    options: {
      "main-db": { type: "string" },
      runs: { type: "string" },
      "dpo-db": { type: "string" },
      profile: { type: "string" },
      profiles: { type: "string" },
      limit: { type: "string" },
      "max-per-video": { type: "string" },
      seed: { type: "string" },
      "exclude-videos": { type: "string" },
      "exclude-videos-file": { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (parsed.values.help) {
    console.log(HELP);
    return;
  }

  const excludeVideos: string[] = [];
  if (parsed.values["exclude-videos"]) {
    excludeVideos.push(...(splitCsvOpt(parsed.values["exclude-videos"]) ?? []));
  }
  if (parsed.values["exclude-videos-file"]) {
    const fileContent = readFileSync(resolve(parsed.values["exclude-videos-file"]), "utf8");
    for (const line of fileContent.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) excludeVideos.push(trimmed);
    }
  }

  const result = seedWeimingziDpoDb({
    mainDbPath: parsed.values["main-db"],
    runIds: parseIdList(parsed.values.runs, "--runs"),
    dpoDbPath: parsed.values["dpo-db"],
    profile: parsed.values.profile ? parseProfileFilter(parsed.values.profile) : undefined,
    profiles: parsed.values.profiles ? splitCsvOpt(parsed.values.profiles) : undefined,
    limit: parsed.values.limit ? parsePositiveInt(parsed.values.limit, "--limit") : undefined,
    maxPerVideo: parsed.values["max-per-video"]
      ? parsePositiveInt(parsed.values["max-per-video"], "--max-per-video")
      : undefined,
    seed: parsed.values.seed ? parsePositiveInt(parsed.values.seed, "--seed") : undefined,
    excludeVideos,
    dryRun: parsed.values["dry-run"],
  });

  console.log(JSON.stringify(result, null, 2));
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isEntrypoint) {
  try {
    main();
  } catch (error) {
    console.error(`错误：${errorMessage(error)}`);
    process.exitCode = 1;
  }
}
