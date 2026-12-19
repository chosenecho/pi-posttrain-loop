import { parseArgs } from "node:util";
import {
  parseDedupPolicy,
  parseFloatOpt,
  parseIdList,
  parseIntOpt,
  parsePositiveInt,
  readSystemPromptOption,
} from "../shared/cli-helpers.js";
import { DEFAULT_CALL_RETRY_DELAY_MS } from "../shared/retry.js";
import { nonEmpty, parseOptionalSftProfile } from "../shared/schema.js";
import { ALL_SFT_PROFILES } from "../shared/types.js";
import {
  getSftStatus,
  runSftDialogueWorkflow,
  runSftExportWorkflow,
  runSftQuestionWorkflow,
} from "../sft/workflows.js";
import { runTextbookCli } from "./textbook.js";

const SFT_HELP = `新工作流：npm run sft -- produce --help
SFT 数据制作（npm run sft -- <weimingzi|textbook> <动作>）

语料集：
  weimingzi    未明子视频语料（纯 DB 驱动的原子化 SFT 流程）
  textbook     教材语料（主机验算账本 + 多轮教材答疑）

weimingzi 原子动作：
  status       查看数据库已入库材料与处理进度
  questions    阶段 1：对已入库材料批量出题入库
  dialogue     阶段 2：对题库执行多轮回答、质检与追问
  export       阶段 3：导出正式 SFT JSONL

textbook 动作：
  status | questions | dialogue | export（运行 npm run sft -- textbook --help 查看选项）

常用示例：
  npm run sft -- weimingzi status
  npm run sft -- weimingzi questions --profile medium --limit 10
  npm run sft -- weimingzi dialogue --profile medium --only-unjudged --concurrency 10
  npm run sft -- weimingzi export --out output/train.jsonl
  npm run sft -- textbook questions --profile medium --limit 10
  npm run sft -- textbook dialogue --profile medium --only-unjudged
  npm run sft -- textbook export --out output/textbook-train.jsonl
`;

const QUESTIONS_HELP = `npm run sft -- weimingzi questions [选项]

对 SQLite 中已入库的 materials 批量出题写入 questions。
常用选项：
  --profile PROFILE         ${ALL_SFT_PROFILES.join(" | ")}（默认 medium）
  --video-ids ID1,ID2       仅对指定 video_id 列表出题
  --limit N                 未出题材料数量上限（默认 10）
  --shuffle                 随机打乱待出题材料顺序
  --seed N                  配合 --shuffle 使用的随机种子
  --force                   忽略已处理指纹强制重出
  --max-questions N         单材料最多保存题数
  --concurrency N           并发数（默认 10）
  --prompts DIR             系统提示词目录（默认 prompts/）
  --question-skill PATH     自定义 question-design SKILL.md 路径
  --db PATH                 SQLite 路径（默认 data/weimingzi-sft-cot.sqlite）
`;

const DIALOGUE_HELP = `npm run sft -- weimingzi dialogue [选项]

对题库执行多轮回答、质检与追问（systemPrompt 仅加载 prompts/*.md，skill 单独注入 input）。
常用选项：
  --profile PROFILE         ${ALL_SFT_PROFILES.join(" | ")}（默认 medium）
  --only-unjudged           仅增量处理未通过且未完成的题
  --video-id ID             仅处理指定 video_id 的问题
  --question-ids ID1,ID2    仅处理指定问题 ID 列表
  --max-turns N             多轮对话轮数（默认 3）
  --max-attempts N          每轮最大返工次数（默认 4）
  --concurrency N           并发数（默认 10）
  --prompts DIR             系统提示词目录（默认 prompts/）
  --answer-style PATH       自定义 answer-style SKILL.md 路径
  --quality-judge PATH      自定义 quality-judge SKILL.md 路径
  --followup-skill PATH     自定义 followup-strategy SKILL.md 路径
  --no-search               关闭默认联网检索
  --db PATH                 SQLite 路径（默认 data/weimingzi-sft-cot.sqlite）
`;

const EXPORT_HELP = `npm run sft -- weimingzi export [选项]

从 SQLite 导出正式 SFT JSONL（不做跨库防泄漏校验，隔离由语料入库保障）。
常用选项：
  --out PATH                输出 JSONL 路径（默认 output/train.jsonl）
  --val-out PATH            验证集 JSONL 路径（需配合 --val-ratio）
  --val-ratio R             按视频切分验证集比例（如 0.1）
  --run ID / --runs ID1,ID2 仅导出指定 run（默认汇总全库正式 SFT run）
  --all-formal              显式汇总全库正式 SFT run
  --exclude-runs ID1,ID2    排除指定 run
  --min-turns N / --max-turns N
  --dedup latest|earliest|error
  --shuffle / --seed N
  --timestamp               为输出文件名附加时间戳
  --system TEXT / --system-file PATH
  --no-generalize-tools
  --no-always-declare-search 关闭默认全样本 tools 搜索声明（默认全部样本声明 web_search）
  --negative-tools-ratio R  （仅配合 --no-always-declare-search 使用）
  --db PATH                 SQLite 路径（默认 data/weimingzi-sft-cot.sqlite）
`;

function parseStringList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const items = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return items.length > 0 ? items : undefined;
}

async function runWeimingziSftCli(args: string[]): Promise<void> {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    console.log(SFT_HELP);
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
        "max-turns": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log("用法：npm run sft -- weimingzi status [--profile PROFILE] [--db PATH]");
      return;
    }
    const report = await getSftStatus({
      dbPath: values.db,
      profile: parseOptionalSftProfile(values.profile),
      maxTurns: parsePositiveInt(values["max-turns"], "--max-turns"),
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (sub === "questions") {
    const { values } = parseArgs({
      args: rest,
      options: {
        db: { type: "string" },
        profile: { type: "string" },
        "video-ids": { type: "string" },
        limit: { type: "string" },
        shuffle: { type: "boolean", default: false },
        seed: { type: "string" },
        force: { type: "boolean", default: false },
        "max-questions": { type: "string" },
        concurrency: { type: "string" },
        "call-attempts": { type: "string" },
        "retry-delay-ms": { type: "string" },
        prompts: { type: "string" },
        "question-skill": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(QUESTIONS_HELP);
      return;
    }
    const summary = await runSftQuestionWorkflow({
      dbPath: values.db,
      profile: parseOptionalSftProfile(values.profile),
      videoIds: parseStringList(values["video-ids"]),
      limit: parsePositiveInt(values.limit, "--limit"),
      shuffle: values.shuffle,
      seed: parseIntOpt(values.seed, "--seed"),
      force: values.force,
      maxQuestionsPerVideo: parsePositiveInt(values["max-questions"], "--max-questions"),
      concurrency: parsePositiveInt(values.concurrency, "--concurrency"),
      callMaxAttempts: parsePositiveInt(values["call-attempts"], "--call-attempts"),
      callRetryDelayMs: parseIntOpt(values["retry-delay-ms"], "--retry-delay-ms") ?? DEFAULT_CALL_RETRY_DELAY_MS,
      promptsDir: values.prompts,
      skillPath: values["question-skill"],
      onProgress: (msg) => console.error(msg),
    });
    console.log(JSON.stringify(summary, null, 2));
    if (Number(summary.errors ?? 0) > 0 || summary.integrityOk === false) {
      process.exitCode = 1;
    }
    return;
  }

  if (sub === "dialogue") {
    const { values } = parseArgs({
      args: rest,
      options: {
        db: { type: "string" },
        profile: { type: "string" },
        "only-unjudged": { type: "boolean", default: false },
        "video-id": { type: "string" },
        "question-ids": { type: "string" },
        "max-turns": { type: "string" },
        "max-attempts": { type: "string" },
        concurrency: { type: "string" },
        "call-attempts": { type: "string" },
        "retry-delay-ms": { type: "string" },
        prompts: { type: "string" },
        "answer-style": { type: "string" },
        "quality-judge": { type: "string" },
        "followup-skill": { type: "string" },
        "no-search": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(DIALOGUE_HELP);
      return;
    }
    const summary = await runSftDialogueWorkflow({
      dbPath: values.db,
      profile: parseOptionalSftProfile(values.profile),
      onlyUnjudged: values["only-unjudged"],
      videoId: values["video-id"],
      questionIds: parseIdList(values["question-ids"], "--question-ids"),
      maxTurns: parsePositiveInt(values["max-turns"], "--max-turns"),
      maxAttempts: parsePositiveInt(values["max-attempts"], "--max-attempts"),
      concurrency: parsePositiveInt(values.concurrency, "--concurrency"),
      callMaxAttempts: parsePositiveInt(values["call-attempts"], "--call-attempts"),
      callRetryDelayMs: parseIntOpt(values["retry-delay-ms"], "--retry-delay-ms") ?? DEFAULT_CALL_RETRY_DELAY_MS,
      promptsDir: values.prompts,
      skillOverrides: {
        answerStyle: values["answer-style"],
        qualityJudge: values["quality-judge"],
        followupSkill: values["followup-skill"],
      },
      ...(values["no-search"] ? { enableSearch: false } : {}),
      onProgress: (msg) => console.error(msg),
    });
    console.log(JSON.stringify(summary, null, 2));
    if (Number(summary.errors ?? 0) > 0 || summary.integrityOk === false) {
      process.exitCode = 1;
    }
    return;
  }

  if (sub === "export") {
    const { values } = parseArgs({
      args: rest,
      options: {
        db: { type: "string" },
        run: { type: "string" },
        runs: { type: "string" },
        "all-formal": { type: "boolean", default: false },
        "exclude-runs": { type: "string" },
        "min-turns": { type: "string" },
        "max-turns": { type: "string" },
        dedup: { type: "string" },
        shuffle: { type: "boolean", default: false },
        seed: { type: "string" },
        out: { type: "string" },
        "val-out": { type: "string" },
        "val-ratio": { type: "string" },
        manifest: { type: "string" },
        timestamp: { type: "boolean", default: false },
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

    if (values.run !== undefined && values.runs !== undefined) {
      throw new Error("--run 与 --runs 不能同时指定");
    }
    const runIds = values.run !== undefined
      ? [parsePositiveInt(values.run, "--run")!]
      : parseIdList(values.runs, "--runs");

    const systemPrompt = await readSystemPromptOption({
      system: values.system,
      systemFile: values["system-file"],
    });

    const report = await runSftExportWorkflow({
      dbPath: values.db,
      runIds,
      allFormal: values["all-formal"] || runIds === undefined,
      excludeRunIds: parseIdList(values["exclude-runs"], "--exclude-runs"),
      minTurns: parsePositiveInt(values["min-turns"], "--min-turns"),
      maxTurns: parsePositiveInt(values["max-turns"], "--max-turns"),
      dedup: parseDedupPolicy(values.dedup),
      shuffle: values.shuffle,
      seed: parseIntOpt(values.seed, "--seed"),
      outPath: nonEmpty(values.out ?? "output/train.jsonl", "--out"),
      valOutPath: values["val-out"],
      valRatio: parseFloatOpt(values["val-ratio"], "--val-ratio"),
      manifestPath: values.manifest,
      timestamp: values.timestamp,
      systemPrompt,
      generalizeTools: !values["no-generalize-tools"],
      alwaysDeclareSearch: !values["no-always-declare-search"],
      negativeToolsRatio: parseFloatOpt(values["negative-tools-ratio"], "--negative-tools-ratio"),
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  throw new Error(`未知 sft weimingzi 动作：${args[0]}（可选：status、questions、dialogue、export）`);
}

export async function runSftCli(args: string[]): Promise<void> {
  if (args[0] === "produce") return (await import("../sft/production/cli.js")).productionCli(args.slice(1));
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    console.log(SFT_HELP);
    return;
  }

  const corpus = args[0]!.toLowerCase();
  const rest = args.slice(1);

  if (corpus === "weimingzi") {
    await runWeimingziSftCli(rest);
    return;
  }
  if (corpus === "textbook") {
    await runTextbookCli(rest);
    return;
  }

  throw new Error(`未知 sft 语料集：${args[0]}（可选：weimingzi、textbook；使用 --help 查看说明）`);
}
