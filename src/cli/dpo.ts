import { readFile } from "node:fs/promises";
import { questionTypes, runDpoPrepareWorkflow } from "../dpo/questions.js";
import { parseArgs } from "node:util";
import { parseProfileFilter } from "../cot/checks.js";
import {
  getDpoStatus,
  runDpoExportWorkflow,
  runDpoJudgeWorkflow,
  runDpoReviewWorkflow,
  runDpoSampleWorkflow,
} from "../dpo/workflows.js";
import {
  parseFloatOpt,
  parsePositiveInt,
  readSystemPromptOption,
} from "../shared/cli-helpers.js";

function dpoProfile(value?: string) {
  return value?.trim().toLowerCase() === "direct" ? "direct" : parseProfileFilter(value);
}

const DPO_HELP = `DPO 偏好数据制作（npm run dpo -- <weimingzi|textbook> <动作>）

语料集：
  weimingzi    未明子视频语料（Outcome-Based On-Policy DPO：去 AI 味 / 去端水，自动保留自带 <think>）
  textbook     教材语料（尚未实现）

weimingzi 动作：
  prepare      语料直接出题并审核，或审核已导入的 SFT 题。sample 自动检查未审题目。
  题型         ${questionTypes.join(", ")}
  status       查看 DPO 题库、采样与裁判配对进度
  sample       调基准模型对题库做 N 次高多样性采样（保留完整 <think> + 正文）
  judge        只评剥离 <think> 后的正文：单点去 AI 味/端水筛选 + 双向换位 Pairwise 精判
  review       生成人工盲评校准 Markdown 审阅稿（默认 output/dpo-pilot-review.md）
  export       导出 ms-swift DPO JSONL（默认 output/dpo-train.jsonl）

常用示例：
  npx tsx scripts/weimingzi/seed-dpo-db.ts --profiles trap,medium,short,long --limit 30
  npm run dpo -- weimingzi status
  npm run dpo -- weimingzi sample --model <candidate-model> --n 4 --limit 30
  npm run dpo -- weimingzi judge --limit 30
  npm run dpo -- weimingzi review --out output/dpo-pilot-review.md
  npm run dpo -- weimingzi export --out output/dpo-train.jsonl --val-ratio 0.1
`;

export async function runDpoCli(args: string[]): Promise<void> {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    console.log(DPO_HELP);
    return;
  }

  const corpus = args[0]!.toLowerCase();
  const rest = args.slice(1);

  if (corpus === "textbook") {
    throw new Error("textbook 语料集的 DPO 流程尚未实现（当前仅支持 weimingzi）");
  }
  if (corpus !== "weimingzi") {
    throw new Error(`未知语料集：${args[0]}（可选：weimingzi、textbook）`);
  }

  if (rest.length === 0 || rest[0] === "-h" || rest[0] === "--help") {
    console.log(DPO_HELP);
    return;
  }

  const action = rest[0]!.toLowerCase();
  const actionArgs = rest.slice(1);

  if (action === "prepare") {
    const { values } = parseArgs({
      args: actionArgs, allowPositionals: false, strict: true,
      options: {
        db: { type: "string" }, input: { type: "string" },
        skills: { type: "string", multiple: true }, "from-sft": { type: "boolean" },
        concurrency: { type: "string" }, limit: { type: "string" }, help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log("weimingzi prepare (--input FILE.jsonl --skills dilemma,pressure [--skills conflict] | --from-sft) [--db PATH] [--limit N] [--concurrency N]");
      console.log(questionTypes.join(", "));
      return;
    }
    const materials = values.input ? (await readFile(values.input, "utf8")).replace(/^\uFEFF/, "")
      .split(/\r?\n/).filter(s => s.trim()).map((line, i) => {
        try { return JSON.parse(line); } catch { throw Error(`输入第 ${i+1} 条 JSON 无效`); }
      }) : undefined;
    console.log(JSON.stringify(await runDpoPrepareWorkflow({
      dbPath: values.db, fromSft: values["from-sft"], materials,
      combinations: values.skills?.map(s => s.split(",").map(t => t.trim())),
      concurrency: values.concurrency ? parsePositiveInt(values.concurrency, "--concurrency") : undefined,
      limit: values.limit ? parsePositiveInt(values.limit, "--limit") : undefined,
    }), null, 2));
    return;
  }

  if (action === "status") {
    const { values } = parseArgs({
      args: actionArgs,
      strict: true,
      allowPositionals: false,
      options: {
        db: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help) {
      console.log("用法：npm run dpo -- weimingzi status [--db <path>] [--json]");
      return;
    }
    const status = getDpoStatus({ dbPath: values.db });
    if (values.json) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    if (!status.exists || !status.summary) {
      console.log(`DPO 数据库尚未初始化：${status.dbPath}`);
      console.log("请先运行：npx tsx scripts/weimingzi/seed-dpo-db.ts --limit 30");
      return;
    }
    const s = status.summary;
    console.log(`weimingzi DPO 数据库：${status.dbPath}（schema: ${s.schemaVersion ?? "unknown"}）`);
    console.log(`  - 已入库题目：${s.totalPrompts}（独立视频 ${s.totalVideos}）`);
    const profileStr = Object.entries(s.byProfile)
      .map(([k, v]) => `${k}:${v}`)
      .join("  ");
    if (profileStr) console.log(`  - 档位分布：${profileStr}`);
    if (s.byQuestionType?.length) {
      console.log("  - 题型统计（全部题目的最近审核，比较与合格按最新裁判批次）");
      for (const row of s.byQuestionType) {
        console.log(`    ${row.types} 题目 ${row.questions}，可采样 ${row.ready}，淘汰 ${row.dropped}，比较 ${row.compared}，合格 ${row.accepted}`);
      }
    }
    if (s.sampleRuns.length > 0) {
      console.log("  - 采样运行（最近 5 次）：");
      for (const r of s.sampleRuns.slice(0, 5)) {
        console.log(
          `    #${r.id} [${r.status}] ${r.candidateName} (${r.modelId}, n=${r.samplesPerPrompt}) | 题=${r.sampledPrompts} ok=${r.okSamples} broken=${r.brokenSamples} err=${r.errorSamples}`,
        );
      }
    }
    if (s.judgeRuns.length > 0) {
      console.log("  - 裁判运行（最近 5 次）：");
      for (const r of s.judgeRuns.slice(0, 5)) {
        console.log(
          `    #${r.id} [${r.status}] sampleRun=#${r.sampleRunId} judge=${r.judgeModel} | screened=${r.screenedSamples} accept=${r.acceptedPairs} reject=${r.rejectedPairs}`,
        );
      }
    }
    return;
  }

  if (action === "sample") {
    const { values } = parseArgs({
      args: actionArgs,
      strict: true,
      allowPositionals: false,
      options: {
        db: { type: "string" },
        "sample-run": { type: "string" },
        candidate: { type: "string" },
        model: { type: "string" },
        "base-url": { type: "string" },
        "api-key": { type: "string" },
        "system-prompt": { type: "string" },
        "system-prompt-file": { type: "string" },
        profile: { type: "string" },
        limit: { type: "string" },
        n: { type: "string" },
        temperature: { type: "string" },
        "top-p": { type: "string" },
        "max-tokens": { type: "string" },
        concurrency: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help) {
      console.log("用法：npm run dpo -- weimingzi sample --model <id> [--candidate <name>] [--n 4] [--temperature 0.9] [--limit 30] [--concurrency 4]");
      return;
    }
    const systemPrompt = await readSystemPromptOption({
      system: values["system-prompt"],
      systemFile: values["system-prompt-file"],
    });
    const res = await runDpoSampleWorkflow({
      dbPath: values.db,
      sampleRunId: values["sample-run"] ? parsePositiveInt(values["sample-run"], "--sample-run") : undefined,
      candidateName: values.candidate,
      modelId: values.model,
      baseUrl: values["base-url"],
      apiKey: values["api-key"],
      systemPrompt,
      profile: values.profile ? dpoProfile(values.profile) : undefined,
      limit: values.limit ? parsePositiveInt(values.limit, "--limit") : undefined,
      samplesPerPrompt: values.n ? parsePositiveInt(values.n, "--n") : undefined,
      temperature: values.temperature ? parseFloatOpt(values.temperature, "--temperature") : undefined,
      topP: values["top-p"] ? parseFloatOpt(values["top-p"], "--top-p") : undefined,
      maxTokens: values["max-tokens"] ? parsePositiveInt(values["max-tokens"], "--max-tokens") : undefined,
      concurrency: values.concurrency ? parsePositiveInt(values.concurrency, "--concurrency") : undefined,
      onProgress: (msg) => console.log(msg),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (action === "judge") {
    const { values } = parseArgs({
      args: actionArgs,
      strict: true,
      allowPositionals: false,
      options: {
        db: { type: "string" },
        "sample-run": { type: "string" },
        "judge-run": { type: "string" },
        "screen-skill": { type: "string" },
        "pairwise-skill": { type: "string" },
        "reuse-pairs": { type: "boolean" },
        profile: { type: "string" },
        limit: { type: "string" },
        "min-chosen-score": { type: "string" },
        "min-score-gap": { type: "string" },
        "allow-slight-win": { type: "boolean", default: false },
        "judge-model": { type: "string" },
        "judge-base-url": { type: "string" },
        "judge-api-key": { type: "string" },
        concurrency: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help) {
      console.log("用法：npm run dpo -- weimingzi judge [--sample-run <id>] [--judge-run <id> --reuse-pairs] [--screen-skill FILE] [--pairwise-skill FILE] [--judge-model <id>] [--limit 30] [--concurrency 4]");
      return;
    }
    const res = await runDpoJudgeWorkflow({
      dbPath: values.db,
      sampleRunId: values["sample-run"] ? parsePositiveInt(values["sample-run"], "--sample-run") : undefined,
      screenSkillPath: values["screen-skill"],
      pairwiseSkillPath: values["pairwise-skill"],
      reusePairs: values["reuse-pairs"],
      judgeRunId: values["judge-run"] ? parsePositiveInt(values["judge-run"], "--judge-run") : undefined,
      profile: values.profile ? dpoProfile(values.profile) : undefined,
      limit: values.limit ? parsePositiveInt(values.limit, "--limit") : undefined,
      minChosenScore: values["min-chosen-score"]
        ? parseFloatOpt(values["min-chosen-score"], "--min-chosen-score")
        : undefined,
      minScoreGap: values["min-score-gap"] ? parseFloatOpt(values["min-score-gap"], "--min-score-gap") : undefined,
      allowSlightWin: values["allow-slight-win"],
      judgeModel: values["judge-model"],
      judgeBaseUrl: values["judge-base-url"],
      judgeApiKey: values["judge-api-key"],
      concurrency: values.concurrency ? parsePositiveInt(values.concurrency, "--concurrency") : undefined,
      onProgress: (msg) => console.log(msg),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (action === "review") {
    const { values } = parseArgs({
      args: actionArgs,
      strict: true,
      allowPositionals: false,
      options: {
        db: { type: "string" },
        "judge-run": { type: "string" },
        profile: { type: "string" },
        limit: { type: "string" },
        seed: { type: "string" },
        out: { type: "string", default: "output/dpo-pilot-review.md" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help) {
      console.log("用法：npm run dpo -- weimingzi review [--judge-run <id>] [--limit 30] [--out output/dpo-pilot-review.md]");
      return;
    }
    const res = await runDpoReviewWorkflow({
      dbPath: values.db,
      judgeRunId: values["judge-run"] ? parsePositiveInt(values["judge-run"], "--judge-run") : undefined,
      profile: values.profile ? dpoProfile(values.profile) : undefined,
      limit: values.limit ? parsePositiveInt(values.limit, "--limit") : undefined,
      seed: values.seed ? parsePositiveInt(values.seed, "--seed") : undefined,
      outPath: values.out,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (action === "export") {
    const { values } = parseArgs({
      args: actionArgs,
      strict: true,
      allowPositionals: false,
      options: {
        db: { type: "string" },
        "judge-run": { type: "string" },
        profile: { type: "string" },
        "system-prompt": { type: "string" },
        "system-prompt-file": { type: "string" },
        "no-shuffle": { type: "boolean", default: false },
        seed: { type: "string" },
        "val-ratio": { type: "string" },
        out: { type: "string", default: "output/dpo-train.jsonl" },
        "val-out": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help) {
      console.log("用法：npm run dpo -- weimingzi export [--judge-run <id>] [--out output/dpo-train.jsonl] [--val-ratio 0.1]");
      return;
    }
    const systemPrompt = await readSystemPromptOption({
      system: values["system-prompt"],
      systemFile: values["system-prompt-file"],
    });
    const res = await runDpoExportWorkflow({
      dbPath: values.db,
      judgeRunId: values["judge-run"] ? parsePositiveInt(values["judge-run"], "--judge-run") : undefined,
      profile: values.profile ? dpoProfile(values.profile) : undefined,
      systemPrompt,
      shuffle: !values["no-shuffle"],
      seed: values.seed ? parsePositiveInt(values.seed, "--seed") : undefined,
      valRatio: values["val-ratio"] ? parseFloatOpt(values["val-ratio"], "--val-ratio") : undefined,
      outPath: values.out,
      valOutPath: values["val-out"],
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  throw new Error(`未知 dpo 动作：${action}（可选：status、sample、judge、review、export）`);
}
