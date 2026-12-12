import { parseArgs } from "node:util";
import {
  parseProfileFilter,
  parseTierFilter,
  type ProfileFilter,
} from "../cot/checks.js";
import type { CotExportFormat } from "../cot/export.js";
import {
  getCotStatus,
  runCotBackfillWorkflow,
  runCotExportWorkflow,
} from "../cot/workflows.js";
import {
  parseDedupPolicy,
  parseFloatOpt,
  parseIdList,
  parseIntOpt,
  parseNonNegativeInt,
  parsePositiveInt,
  readSystemPromptOption,
} from "../shared/cli-helpers.js";
import { nonEmpty } from "../shared/schema.js";
import { ALL_SFT_PROFILES } from "../shared/types.js";

type CotBackfillMode = "pilot" | "full";
interface CotBackfillPreset {
  readonly name: CotBackfillMode;
  readonly description: string;
  readonly limit?: number;
  readonly stratified?: boolean;
  readonly seed?: number;
  readonly onlyMissing: boolean;
  readonly concurrency?: number;
  readonly profile?: ProfileFilter;
}

const COT_BACKFILL_PRESETS: Record<CotBackfillMode, CotBackfillPreset> = {
  pilot: {
    name: "pilot",
    description: "30 轮分层试点（按档位×轮次均衡抽样，默认 seed=42，跳过已通过轮次）",
    limit: 30,
    stratified: true,
    seed: 42,
    onlyMissing: true,
    concurrency: 10,
  },
  full: {
    name: "full",
    description: "全量增量补写（自动跳过已通过质检的轮次，默认并发 10）",
    onlyMissing: true,
    concurrency: 10,
  },
};

type CotExportPresetName = "train-cot" | "train-cot-val";
interface CotExportPreset {
  readonly name: CotExportPresetName;
  readonly description: string;
  readonly format: CotExportFormat;
  readonly expandTurns: boolean;
  readonly shuffle?: boolean;
  readonly seed?: number;
  readonly valRatio?: number;
}

const COT_EXPORT_PRESETS: Record<CotExportPresetName, CotExportPreset> = {
  "train-cot": {
    name: "train-cot",
    description: "按轮展开、inline 格式导出全库正式训练集 CoT 样本（适配 ms-swift 4.6.0）",
    format: "inline",
    expandTurns: true,
  },
  "train-cot-val": {
    name: "train-cot-val",
    description: "按轮展开、inline 格式导出，固定种子打乱并按视频切出 10% 验证集",
    format: "inline",
    expandTurns: true,
    shuffle: true,
    seed: 42,
    valRatio: 0.1,
  },
};

function resolveCotExportPreset(raw: string | undefined): CotExportPreset | undefined {
  if (raw === undefined) return undefined;
  const key = raw.trim().toLowerCase() as CotExportPresetName;
  if (!(key in COT_EXPORT_PRESETS)) {
    throw new Error(`未知 cot export 预设：${raw}（可选：${Object.keys(COT_EXPORT_PRESETS).join(", ")}）`);
  }
  return COT_EXPORT_PRESETS[key];
}

const COT_HELP = `CoT 脱稿思考链制作（npm run cot -- <weimingzi|textbook> <动作>）

语料集：
  weimingzi    未明子视频语料（从已通过的 SFT 对话逆向补写脱稿 <think>）
  textbook     教材语料（尚未实现）

weimingzi 动作：
  pilot        30 轮分层抽样试点补写（自动跳过已通过轮次，可叠加任意筛选参数）
  full         全量增量补写（自动跳过已通过轮次，可叠加任意筛选参数）
  review       生成人工抽检 Markdown 审阅稿（默认 output/cot-review.md）
  export       导出 CoT JSONL（默认 output/train-cot.jsonl + output/val-cot.jsonl）
  status       查看各档位与轮次的 CoT 覆盖率与待补写数量

常用示例：
  npm run cot -- weimingzi status
  npm run cot -- weimingzi pilot --review-md output/cot-pilot-review.md
  npm run cot -- weimingzi full --concurrency 10
  npm run cot -- weimingzi review
  npm run cot -- weimingzi export
`;

const EXPORT_SELECTION_HELP = `导出筛选与完整性：
  默认按轮展开：--tier 筛选目标轮，保留此前全部问答正文；历史 assistant 不附 CoT。
  --no-expand-turns：--tier 按末轮答案的长度档位选择整段，入选后保留全部轮次。
  完整模式要求轮次连续且恰为 1..turnCount，每轮都有通过质检的 CoT；有缺口则跳过整段。
  默认保存 <out>.manifest.json。
`;

const RUN_HELP = `npm run cot -- weimingzi <pilot|full> [选项]

  pilot        ${COT_BACKFILL_PRESETS.pilot.description}
  full         ${COT_BACKFILL_PRESETS.full.description}

常用选项：
  --limit N                 覆盖本次最多补写轮次数
  --stratified              按档位 × 轮次分层抽样
  --profile FILTER          筛选来源风格：all | ${ALL_SFT_PROFILES.join(" | ")}
  --tier LIST               筛选长度档位，逗号分隔：short,medium,long
  --runs ID1,ID2            仅筛选指定 answer_judge run_id
  --concurrency N           并发数（默认 10）
  --max-rewrites N          每轮最大返工次数（默认 6，允许 0–10）
  --no-llm-judge            关闭 LLM 盲审裁判（仅跑硬安全阀）
  --review-md PATH          跑完自动生成人工抽检 Markdown 审阅稿
  --export PATH             跑完自动导出 CoT JSONL
`;

const EXPORT_HELP = `npm run cot -- weimingzi export [选项]

默认零参数行为：使用 train-cot-val 预设，导出到 output/train-cot.jsonl 与 output/val-cot.jsonl。

内置预设（--preset）：
${Object.values(COT_EXPORT_PRESETS).map((p) => `  ${p.name.padEnd(16)} ${p.description}`).join("\n")}

常用选项：
  --preset NAME             train-cot | train-cot-val
  --cot-run ID              指定导出的 cot_run_id（默认跨全部 run 取最新通过）
  --out PATH                输出 JSONL 路径（默认 output/train-cot.jsonl）
  --val-out PATH            验证集 JSONL 路径（默认搭配 train-cot-val 输出 output/val-cot.jsonl）
  --format FORMAT           inline（默认）| reasoning_content
  --no-expand-turns         关闭按轮展开
  --profile FILTER          all | ${ALL_SFT_PROFILES.join(" | ")}
  --tier LIST               short,medium,long
  --no-always-declare-search 关闭默认全样本 tools 搜索声明（默认全部样本声明 web_search）

${EXPORT_SELECTION_HELP}
`;

function parseExportFormat(raw: string | undefined): CotExportFormat | undefined {
  if (raw === undefined) return undefined;
  const fmt = raw.trim() as CotExportFormat;
  if (fmt !== "inline" && fmt !== "reasoning_content") {
    throw new Error("--format 必须为 inline 或 reasoning_content");
  }
  return fmt;
}

async function runWeimingziCotCli(args: string[]): Promise<void> {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    console.log(COT_HELP);
    return;
  }

  const sub = args[0]!.toLowerCase();
  const rest = args.slice(1);

  if (sub === "status") {
    const { values } = parseArgs({
      args: rest,
      options: {
        db: { type: "string" },
        profile: { type: "string" },
        tier: { type: "string" },
        runs: { type: "string" },
        "exclude-runs": { type: "string" },
        "min-turns": { type: "string" },
        "max-turns": { type: "string" },
        dedup: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log("用法：npm run cot -- weimingzi status [--profile FILTER] [--tier short,medium,long]");
      return;
    }
    const status = getCotStatus({
      dbPath: values.db,
      profile: values.profile !== undefined ? parseProfileFilter(values.profile, "--profile") : undefined,
      tiers: values.tier !== undefined ? parseTierFilter(values.tier, "--tier") : undefined,
      runIds: parseIdList(values.runs, "--runs"),
      excludeRunIds: parseIdList(values["exclude-runs"], "--exclude-runs"),
      minTurns: parsePositiveInt(values["min-turns"], "--min-turns"),
      maxTurns: parsePositiveInt(values["max-turns"], "--max-turns"),
      dedup: parseDedupPolicy(values.dedup),
    });
    console.log(JSON.stringify(status, null, 2));
    return;
  }

  if (sub === "pilot" || sub === "full") {
    const preset = COT_BACKFILL_PRESETS[sub];
    const { values } = parseArgs({
      args: rest,
      options: {
        db: { type: "string" },
        profile: { type: "string" },
        tier: { type: "string" },
        runs: { type: "string" },
        "exclude-runs": { type: "string" },
        "min-turns": { type: "string" },
        "max-turns": { type: "string" },
        dedup: { type: "string" },
        "only-missing": { type: "boolean", default: false },
        limit: { type: "string" },
        stratified: { type: "boolean", default: false },
        seed: { type: "string" },
        concurrency: { type: "string" },
        "max-rewrites": { type: "string" },
        "no-llm-judge": { type: "boolean", default: false },
        "call-attempts": { type: "string" },
        "retry-delay-ms": { type: "string" },
        "writer-thinking": { type: "string" },
        "judge-thinking": { type: "string" },
        "max-chars": { type: "string" },
        "max-verbatim-run": { type: "string" },
        "writer-skill": { type: "string" },
        "judge-skill": { type: "string" },
        prompts: { type: "string" },
        "review-md": { type: "string" },
        export: { type: "string" },
        "val-out": { type: "string" },
        "val-ratio": { type: "string" },
        manifest: { type: "string" },
        format: { type: "string" },
        "no-expand-turns": { type: "boolean", default: false },
        shuffle: { type: "boolean", default: false },
        system: { type: "string" },
        "system-file": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(RUN_HELP);
      return;
    }

    const systemPrompt = await readSystemPromptOption({
      system: values.system,
      systemFile: values["system-file"],
    });
    const summary = await runCotBackfillWorkflow({
      dbPath: values.db,
      profile: values.profile !== undefined ? parseProfileFilter(values.profile, "--profile") : preset.profile,
      tiers: values.tier !== undefined ? parseTierFilter(values.tier, "--tier") : undefined,
      runIds: parseIdList(values.runs, "--runs"),
      excludeRunIds: parseIdList(values["exclude-runs"], "--exclude-runs"),
      minTurns: parsePositiveInt(values["min-turns"], "--min-turns"),
      maxTurns: parsePositiveInt(values["max-turns"], "--max-turns"),
      dedup: parseDedupPolicy(values.dedup),
      onlyMissing: values["only-missing"] || preset.onlyMissing,
      limit: parsePositiveInt(values.limit, "--limit") ?? preset.limit,
      stratified: values.stratified || Boolean(preset.stratified),
      seed: parseIntOpt(values.seed, "--seed") ?? preset.seed,
      concurrency: parsePositiveInt(values.concurrency, "--concurrency") ?? preset.concurrency,
      maxRewrites: parseNonNegativeInt(values["max-rewrites"], "--max-rewrites"),
      noLlmJudge: values["no-llm-judge"],
      callMaxAttempts: parsePositiveInt(values["call-attempts"], "--call-attempts"),
      callRetryDelayMs: parseIntOpt(values["retry-delay-ms"], "--retry-delay-ms"),
      writerThinking: values["writer-thinking"],
      judgeThinking: values["judge-thinking"],
      maxChars: parsePositiveInt(values["max-chars"], "--max-chars"),
      maxVerbatimRun: parsePositiveInt(values["max-verbatim-run"], "--max-verbatim-run"),
      writerSkillPath: values["writer-skill"],
      judgeSkillPath: values["judge-skill"],
      promptsDir: values.prompts,
      reviewMdPath: values["review-md"],
      exportOutPath: values.export,
      valOutPath: values["val-out"],
      valRatio: parseFloatOpt(values["val-ratio"], "--val-ratio"),
      manifestPath: values.manifest,
      format: parseExportFormat(values.format),
      expandTurns: !values["no-expand-turns"],
      shuffle: values.shuffle,
      systemPrompt,
      onProgress: (line) => process.stderr.write(line),
    });
    console.log(JSON.stringify({ mode: preset.name, ...summary }, null, 2));
    return;
  }

  if (sub === "review") {
    const { values } = parseArgs({
      args: rest,
      options: {
        db: { type: "string" },
        "cot-run": { type: "string" },
        out: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log("用法：npm run cot -- weimingzi review [--out output/cot-review.md] [--cot-run ID]");
      return;
    }
    const report = await runCotExportWorkflow({
      dbPath: values.db,
      cotRunId: parsePositiveInt(values["cot-run"], "--cot-run"),
      reviewMdPath: nonEmpty(values.out ?? "output/cot-review.md", "--out"),
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (sub === "export") {
    const { values } = parseArgs({
      args: rest,
      options: {
        preset: { type: "string" },
        db: { type: "string" },
        "cot-run": { type: "string" },
        profile: { type: "string" },
        tier: { type: "string" },
        runs: { type: "string" },
        "exclude-runs": { type: "string" },
        "min-turns": { type: "string" },
        "max-turns": { type: "string" },
        dedup: { type: "string" },
        out: { type: "string" },
        "val-out": { type: "string" },
        "val-ratio": { type: "string" },
        manifest: { type: "string" },
        "review-md": { type: "string" },
        format: { type: "string" },
        "no-expand-turns": { type: "boolean", default: false },
        shuffle: { type: "boolean", default: false },
        seed: { type: "string" },
        system: { type: "string" },
        "system-file": { type: "string" },
        "no-generalize-tools": { type: "boolean", default: false },
        "no-always-declare-search": { type: "boolean", default: false },
        "negative-tools-ratio": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(EXPORT_HELP);
      return;
    }

    const useDefaultExport = values.out === undefined && values["review-md"] === undefined && values.preset === undefined;
    const preset = resolveCotExportPreset(values.preset ?? (useDefaultExport ? "train-cot-val" : undefined));
    const outPath = values.out !== undefined
      ? nonEmpty(values.out, "--out")
      : useDefaultExport
        ? "output/train-cot.jsonl"
        : undefined;
    const valOutPath = values["val-out"] ?? (useDefaultExport ? "output/val-cot.jsonl" : undefined);
    const valRatio = parseFloatOpt(values["val-ratio"], "--val-ratio")
      ?? (valOutPath !== undefined ? preset?.valRatio : undefined);
    const systemPrompt = await readSystemPromptOption({
      system: values.system,
      systemFile: values["system-file"],
    });

    const report = await runCotExportWorkflow({
      dbPath: values.db,
      cotRunId: parsePositiveInt(values["cot-run"], "--cot-run"),
      profile: values.profile !== undefined ? parseProfileFilter(values.profile, "--profile") : undefined,
      tiers: values.tier !== undefined ? parseTierFilter(values.tier, "--tier") : undefined,
      runIds: parseIdList(values.runs, "--runs"),
      excludeRunIds: parseIdList(values["exclude-runs"], "--exclude-runs"),
      minTurns: parsePositiveInt(values["min-turns"], "--min-turns"),
      maxTurns: parsePositiveInt(values["max-turns"], "--max-turns"),
      dedup: parseDedupPolicy(values.dedup),
      outPath,
      valOutPath,
      valRatio,
      manifestPath: values.manifest,
      reviewMdPath: values["review-md"],
      format: parseExportFormat(values.format) ?? preset?.format,
      expandTurns: values["no-expand-turns"] ? false : (preset?.expandTurns ?? true),
      shuffle: values.shuffle || Boolean(preset?.shuffle),
      seed: parseIntOpt(values.seed, "--seed") ?? preset?.seed,
      systemPrompt,
      generalizeTools: !values["no-generalize-tools"],
      alwaysDeclareSearch: !values["no-always-declare-search"],
      negativeToolsRatio: parseFloatOpt(values["negative-tools-ratio"], "--negative-tools-ratio"),
    });
    console.log(JSON.stringify({ ...(preset ? { preset: preset.name } : {}), ...report }, null, 2));
    return;
  }

  throw new Error(`未知 cot weimingzi 动作：${args[0]}（可选：pilot、full、review、export、status）`);
}

export async function runCotCli(args: string[]): Promise<void> {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    console.log(COT_HELP);
    return;
  }

  const corpus = args[0]!.toLowerCase();
  const rest = args.slice(1);

  if (corpus === "weimingzi") {
    await runWeimingziCotCli(rest);
    return;
  }
  if (corpus === "textbook") {
    throw new Error("textbook 语料集的 CoT 制作流程尚未实现（当前仅支持 weimingzi）。");
  }

  throw new Error(`未知 cot 语料集：${args[0]}（可选：weimingzi、textbook；使用 --help 查看说明）`);
}
