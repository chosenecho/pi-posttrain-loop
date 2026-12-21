import { parseArgs } from "node:util";
import {
  ALL_CPT_TIERS,
  ALL_CPT_VIEWS,
  getCptStatusWorkflow,
  runCptExportWorkflow,
  runCptReviewWorkflow,
  runCptRewriteWorkflow,
  runCptSynthesizeWorkflow,
  runCptTierWorkflow,
  type CptArtifactStatus,
  type CptRewriteView,
  type CptTier,
} from "../cpt/index.js";
import {
  parseFloatOpt,
  parseIntOpt,
  parseNonNegativeInt,
  parsePositiveInt,
  splitCsvOpt,
} from "../shared/cli-helpers.js";
import { validateConcurrency } from "../shared/schema.js";

const CPT_HELP = `CPT 持续预训练语料精炼（npm run cpt -- <weimingzi|textbook> <动作>）

语料集：
  weimingzi    未明子视频语料（data/weimingzi-cpt.sqlite，面向 ms-swift PT 导出）
  textbook     教材语料（尚未实现）

weimingzi 动作：
  status       只读查看 CPT 库材料、分层、各视角改写、综述与导出进度
  tier         规则预筛 + LLM 价值分层（A / B / drop）与主题标注
  rewrite      单篇多视角改写（v0_source 规则精洗 / v1_essay 书面精炼 / v2_notes 概念框架笔记）
  synthesize   基于已通过的 Tier-A v2_notes 聚合生成跨篇主题综述（v3_synthesis）
  review       导出人工盲审 Markdown（默认 output/cpt/reviews/pilot-review.md）
  export       按 cluster_id 确定性留出 heldout 并导出 ms-swift PT JSONL + manifest

分层范围：rewrite、synthesize、review、export 可传 --tier-combo HASH|legacy，默认使用最近一次带组合的分层。

常用示例：
  npm run cpt -- weimingzi status
  npm run cpt -- weimingzi tier --stratified --limit 50 --concurrency 10
  npm run cpt -- weimingzi rewrite --view v0_source --tier A,B
  npm run cpt -- weimingzi rewrite --view v1_essay --tier A,B --stratified --limit 50 --review-md output/cpt/reviews/pilot-v1.md
  npm run cpt -- weimingzi rewrite --view v2_notes --tier A --stratified --limit 25 --review-md output/cpt/reviews/pilot-v2.md
  npm run cpt -- weimingzi synthesize --dry-run
  npm run cpt -- weimingzi synthesize --limit 10 --concurrency 4 --review-md output/cpt/reviews/pilot-v3.md
  npm run cpt -- weimingzi review --view v1_essay,v2_notes --limit 20 --out output/cpt/reviews/pilot-review.md
  npm run cpt -- weimingzi export --out output/cpt/exports/weimingzi-domain.train.jsonl --heldout-out output/cpt/exports/weimingzi-heldout.jsonl --shuffle
`;

function parseCptTiers(raw: string | undefined): CptTier[] | undefined {
  const list = splitCsvOpt(raw);
  if (!list) return undefined;
  const out: CptTier[] = [];
  for (const item of list) {
    const normalized = item === "a" ? "A" : item === "b" ? "B" : item.toLowerCase() === "drop" ? "drop" : item;
    if (!(ALL_CPT_TIERS as readonly string[]).includes(normalized)) {
      throw new Error(`--tier 仅支持 ${ALL_CPT_TIERS.join(",")}，当前值：${item}`);
    }
    out.push(normalized as CptTier);
  }
  return [...new Set(out)];
}

function parseCptViews(raw: string | undefined): CptRewriteView[] | undefined {
  const list = splitCsvOpt(raw);
  if (!list) return undefined;
  const out: CptRewriteView[] = [];
  for (const item of list) {
    const normalized = item.toLowerCase();
    if (!(ALL_CPT_VIEWS as readonly string[]).includes(normalized)) {
      throw new Error(`--view 仅支持 ${ALL_CPT_VIEWS.join(",")}，当前值：${item}`);
    }
    out.push(normalized as CptRewriteView);
  }
  return [...new Set(out)];
}

function parseCptStatuses(raw: string | undefined): CptArtifactStatus[] | undefined {
  const list = splitCsvOpt(raw);
  if (!list) return undefined;
  const valid = new Set<CptArtifactStatus>(["draft", "pass", "revise", "drop", "error"]);
  const out: CptArtifactStatus[] = [];
  for (const item of list) {
    const normalized = item.toLowerCase() as CptArtifactStatus;
    if (!valid.has(normalized)) {
      throw new Error(`--status 仅支持 draft,pass,revise,drop,error，当前值：${item}`);
    }
    out.push(normalized);
  }
  return [...new Set(out)];
}

async function runWeimingziCptCli(args: string[]): Promise<void> {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    console.log(CPT_HELP);
    return;
  }

  const action = args[0]!.toLowerCase();
  const rest = args.slice(1);

  if (action === "status") {
    const { values } = parseArgs({
      args: rest,
      options: {
        db: { type: "string" },
        "cpt-db": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log("用法：npm run cpt -- weimingzi status [--db FILE]");
      return;
    }
    if (values.db && values["cpt-db"]) throw new Error("--db 与 --cpt-db 不能同时指定");
    const report = getCptStatusWorkflow({ dbPath: values["cpt-db"] ?? values.db });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (action === "tier") {
    const { values } = parseArgs({
      args: rest,
      options: {
        db: { type: "string" },
        "cpt-db": { type: "string" },
        limit: { type: "string" },
        stratified: { type: "boolean", default: false },
        seed: { type: "string" },
        all: { type: "boolean", default: false },
        "rules-only": { type: "boolean", default: false },
        concurrency: { type: "string" },
        "call-max-attempts": { type: "string" },
        "call-retry-delay-ms": { type: "string" },
        prompts: { type: "string" },
        skills: { type: "string" },
        "tier-skill": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(
        "用法：npm run cpt -- weimingzi tier [--limit N] [--stratified] [--seed 42] [--rules-only] [--all] [--concurrency 10] [--db FILE]",
      );
      return;
    }
    if (values.db && values["cpt-db"]) throw new Error("--db 与 --cpt-db 不能同时指定");
    const concurrency = values.concurrency !== undefined
      ? validateConcurrency(parsePositiveInt(values.concurrency, "--concurrency")!)
      : undefined;
    const report = await runCptTierWorkflow({
      dbPath: values["cpt-db"] ?? values.db,
      limit: parsePositiveInt(values.limit, "--limit"),
      stratified: values.stratified,
      seed: parseIntOpt(values.seed, "--seed"),
      onlyUntiered: !values.all,
      rulesOnly: values["rules-only"],
      concurrency,
      callMaxAttempts: parsePositiveInt(values["call-max-attempts"], "--call-max-attempts"),
      callRetryDelayMs: parseNonNegativeInt(values["call-retry-delay-ms"], "--call-retry-delay-ms"),
      promptsDir: values.prompts,
      skillsDir: values.skills,
      tierSkillPath: values["tier-skill"],
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (action === "rewrite") {
    const { values } = parseArgs({
      args: rest,
      options: {
        db: { type: "string" },
        "cpt-db": { type: "string" },
        view: { type: "string" },
        "tier-combo": { type: "string" },
        tier: { type: "string" },
        "material-ids": { type: "string" },
        limit: { type: "string" },
        stratified: { type: "boolean", default: false },
        seed: { type: "string" },
        force: { type: "boolean", default: false },
        "max-revisions": { type: "string" },
        "long-threshold": { type: "string" },
        "window-chars": { type: "string" },
        "no-judge": { type: "boolean", default: false },
        concurrency: { type: "string" },
        "call-max-attempts": { type: "string" },
        "call-retry-delay-ms": { type: "string" },
        prompts: { type: "string" },
        skills: { type: "string" },
        "rewrite-skill": { type: "string" },
        "judge-skill": { type: "string" },
        "review-md": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(
        "用法：npm run cpt -- weimingzi rewrite [--tier-combo HASH|legacy] --view <v0_source|v1_essay|v2_notes> [--tier A,B] [--limit N] [--stratified] [--seed 42] [--max-revisions 2] [--concurrency 6] [--review-md FILE]",
      );
      return;
    }
    if (values.db && values["cpt-db"]) throw new Error("--db 与 --cpt-db 不能同时指定");
    const parsedViews = parseCptViews(values.view);
    if (!parsedViews || parsedViews.length !== 1) {
      throw new Error("rewrite 必须指定单个 --view（v0_source、v1_essay 或 v2_notes）");
    }
    const concurrency = values.concurrency !== undefined
      ? validateConcurrency(parsePositiveInt(values.concurrency, "--concurrency")!)
      : undefined;
    const materialIds = values["material-ids"]
      ? values["material-ids"]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => {
            const n = Number(s);
            if (!Number.isSafeInteger(n) || n <= 0) {
              throw new Error(`--material-ids 包含非法正整数：${s}`);
            }
            return n;
          })
      : undefined;
    const report = await runCptRewriteWorkflow({
      dbPath: values["cpt-db"] ?? values.db,
      view: parsedViews[0]!,
      tierCombo: values["tier-combo"],
      tiers: parseCptTiers(values.tier),
      materialIds,
      limit: parsePositiveInt(values.limit, "--limit"),
      stratified: values.stratified,
      seed: parseIntOpt(values.seed, "--seed"),
      force: values.force,
      maxRevisions: parseNonNegativeInt(values["max-revisions"], "--max-revisions"),
      longThreshold: parsePositiveInt(values["long-threshold"], "--long-threshold"),
      windowChars: parsePositiveInt(values["window-chars"], "--window-chars"),
      useLlmJudge: !values["no-judge"],
      concurrency,
      callMaxAttempts: parsePositiveInt(values["call-max-attempts"], "--call-max-attempts"),
      callRetryDelayMs: parseNonNegativeInt(values["call-retry-delay-ms"], "--call-retry-delay-ms"),
      promptsDir: values.prompts,
      skillsDir: values.skills,
      rewriteSkillPath: values["rewrite-skill"],
      judgeSkillPath: values["judge-skill"],
      reviewMdPath: values["review-md"],
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (action === "review") {
    const { values } = parseArgs({
      args: rest,
      options: {
        db: { type: "string" },
        "cpt-db": { type: "string" },
        view: { type: "string" },
        "tier-combo": { type: "string" },
        combo: { type: "string" },
        status: { type: "string" },
        limit: { type: "string" },
        out: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(
        "用法：npm run cpt -- weimingzi review [--tier-combo HASH|legacy] [--combo HASH] [--view v1_essay,v2_notes] [--status pass,drop] [--limit 20] [--out output/cpt/reviews/pilot-review.md]",
      );
      return;
    }
    if (values.db && values["cpt-db"]) throw new Error("--db 与 --cpt-db 不能同时指定");
    const report = await runCptReviewWorkflow({
      dbPath: values["cpt-db"] ?? values.db,
      tierCombo: values["tier-combo"],
      combo: values.combo,
      views: parseCptViews(values.view),
      statuses: parseCptStatuses(values.status),
      limit: parsePositiveInt(values.limit, "--limit"),
      outPath: values.out,
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (action === "export") {
    const { values } = parseArgs({
      args: rest,
      options: {
        db: { type: "string" },
        "cpt-db": { type: "string" },
        out: { type: "string" },
        "heldout-out": { type: "string" },
        "no-heldout": { type: "boolean", default: false },
        manifest: { type: "string" },
        views: { type: "string" },
        "tier-combo": { type: "string" },
        combo: { type: "string" },
        "no-syntheses": { type: "boolean", default: false },
        "heldout-ratio": { type: "string" },
        "heldout-salt": { type: "string" },
        "v0-max-chars": { type: "string" },
        shuffle: { type: "boolean", default: false },
        seed: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(
        "用法：npm run cpt -- weimingzi export [--tier-combo HASH|legacy] [--out output/cpt/exports/weimingzi-domain.train.jsonl] [--heldout-out output/cpt/exports/weimingzi-heldout.jsonl] [--heldout-ratio 0.05] [--combo HASH] [--views v0_source,v1_essay,v2_notes] [--shuffle] [--seed 42]",
      );
      return;
    }
    if (values.db && values["cpt-db"]) throw new Error("--db 与 --cpt-db 不能同时指定");
    if (values["no-heldout"] && values["heldout-out"] !== undefined) {
      throw new Error("--no-heldout 与 --heldout-out 不能同时指定");
    }
    const report = await runCptExportWorkflow({
      dbPath: values["cpt-db"] ?? values.db,
      outPath: values.out,
      heldoutOutPath: values["no-heldout"] ? null : values["heldout-out"],
      manifestPath: values.manifest,
      views: parseCptViews(values.views),
      tierCombo: values["tier-combo"],
      combo: values.combo,
      includeSyntheses: !values["no-syntheses"],
      heldoutRatio: parseFloatOpt(values["heldout-ratio"], "--heldout-ratio"),
      heldoutSalt: values["heldout-salt"],
      v0MaxChars: parsePositiveInt(values["v0-max-chars"], "--v0-max-chars"),
      shuffle: values.shuffle,
      seed: parseIntOpt(values.seed, "--seed"),
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (action === "synthesize") {
    const { values } = parseArgs({
      args: rest,
      options: {
        db: { type: "string" },
        "cpt-db": { type: "string" },
        limit: { type: "string" },
        "min-sources": { type: "string" },
        "max-sources": { type: "string" },
        "max-input-chars": { type: "string" },
        "include-heldout": { type: "boolean", default: false },
        "heldout-ratio": { type: "string" },
        "heldout-salt": { type: "string" },
        force: { type: "boolean", default: false },
        topics: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        "max-revisions": { type: "string" },
        "no-judge": { type: "boolean", default: false },
        concurrency: { type: "string" },
        "call-max-attempts": { type: "string" },
        "call-retry-delay-ms": { type: "string" },
        prompts: { type: "string" },
        skills: { type: "string" },
        "tier-combo": { type: "string" },
        "notes-combo": { type: "string" },
        "synthesize-skill": { type: "string" },
        "judge-skill": { type: "string" },
        "review-md": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(
        "用法：npm run cpt -- weimingzi synthesize [--tier-combo HASH|legacy] [--notes-combo HASH] [--dry-run] [--limit N] [--min-sources 3] [--max-sources 6] [--concurrency 4] [--review-md FILE]",
      );
      return;
    }
    if (values.db && values["cpt-db"]) throw new Error("--db 与 --cpt-db 不能同时指定");
    const concurrency =
      values.concurrency !== undefined
        ? validateConcurrency(parsePositiveInt(values.concurrency, "--concurrency")!)
        : undefined;
    const topics = values.topics
      ? values.topics
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const report = await runCptSynthesizeWorkflow({
      dbPath: values["cpt-db"] ?? values.db,
      topics,
      limit: parsePositiveInt(values.limit, "--limit"),
      minSources: parsePositiveInt(values["min-sources"], "--min-sources"),
      maxSources: parsePositiveInt(values["max-sources"], "--max-sources"),
      maxInputChars: parsePositiveInt(values["max-input-chars"], "--max-input-chars"),
      excludeHeldout: !values["include-heldout"],
      heldoutRatio: parseFloatOpt(values["heldout-ratio"], "--heldout-ratio"),
      heldoutSalt: values["heldout-salt"],
      force: values.force,
      dryRun: values["dry-run"],
      maxRevisions: parseNonNegativeInt(values["max-revisions"], "--max-revisions"),
      useLlmJudge: !values["no-judge"],
      concurrency,
      callMaxAttempts: parsePositiveInt(values["call-max-attempts"], "--call-max-attempts"),
      callRetryDelayMs: parseNonNegativeInt(values["call-retry-delay-ms"], "--call-retry-delay-ms"),
      promptsDir: values.prompts,
      skillsDir: values.skills,
      tierCombo: values["tier-combo"],
      notesCombo: values["notes-combo"],
      synthesizeSkillPath: values["synthesize-skill"],
      judgeSkillPath: values["judge-skill"],
      reviewMdPath: values["review-md"],
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  throw new Error(`未知 cpt weimingzi 动作：${args[0]}（可选：status、tier、rewrite、synthesize、review、export）`);
}

export async function runCptCli(args: string[]): Promise<void> {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    console.log(CPT_HELP);
    return;
  }

  const corpus = args[0]!.toLowerCase();
  const rest = args.slice(1);

  if (corpus === "weimingzi") {
    await runWeimingziCptCli(rest);
    return;
  }
  if (corpus === "textbook") {
    throw new Error("textbook 语料集的 CPT 制作流程尚未实现（当前仅支持 weimingzi）。");
  }

  throw new Error(`未知 cpt 语料集：${args[0]}（可选：weimingzi、textbook；使用 --help 查看说明）`);
}
