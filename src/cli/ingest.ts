import { parseArgs } from "node:util";
import {
  DEFAULT_WEIMINGZI_RELEASE_REPO,
  DEFAULT_WEIMINGZI_RELEASE_TAG,
  cleanWeimingziCorpusWorkflow,
  fetchWeimingziReleaseWorkflow,
  getWeimingziCorpusStatusWorkflow,
  planWeimingziIngestWorkflow,
  runWeimingziIngestWorkflow,
} from "../ingest/index.js";
import { splitCsvOpt } from "../shared/cli-helpers.js";

const INGEST_HELP = `独立语料入库模块（ingest <语料集> <动作>）

用法：
  npm run ingest -- weimingzi <fetch|plan|run|clean|status> [选项]

定位：
  仅负责把上游语料安全拉取、校验、聚类去重并写入独立中立的语料底库（data/weimingzi-corpus.sqlite）。
  入库与清洗产物不属于任何下游流程（sft / eval / cot / cpt），不会触碰 weimingzi-sft-cot.sqlite 或 weimingzi-eval.sqlite。
  清洗始终保留原文不删行，仅更新 documents.doc_kind / usable / exclude_reason。

动作：
  fetch   从 GitHub Release 拉取压缩包、校验 SHA256SUMS.txt 与 MANIFEST.json 并安全解压到本地缓存
  plan    读取并校验文稿、执行防泄漏聚类与去重，只读输出统计与可选审计清单（不写入 SQLite）
  run     拉取/复用缓存并 1:1 写入独立语料底库 data/weimingzi-corpus.sqlite（含完整元数据、聚类与去重标注）
  clean   按确定性规则标注文体与可用性（doc_kind / usable / exclude_reason，不删原文、不复制正文）
  status  只读查看独立语料底库 data/weimingzi-corpus.sqlite 的入库与清洗统计

常用选项（fetch / plan / run）：
  --corpus-db FILE        覆盖独立语料底库路径（默认 data/weimingzi-corpus.sqlite）
  --source-dir DIR        使用已解压的本地目录（跳过网络拉取）
  --polished-db FILE      显式指定源 polished.db 路径
  --repo OWNER/REPO       GitHub 仓库（默认 ${DEFAULT_WEIMINGZI_RELEASE_REPO}）
  --tag TAG               Release 标签（默认 ${DEFAULT_WEIMINGZI_RELEASE_TAG}）
  --cache-dir DIR         Release 缓存根目录（默认 data/releases）
  --force                 强制重新下载与解压
  --groups LIST           按平台分组过滤（如 bili_23191782,yt_wujixuanshi）
  --statuses LIST         按润色状态过滤（默认全部保留：completed,completed_with_failures）
  --videos LIST           按 video_id 或 videoKey 过滤（逗号分隔）
  --no-dedup              保留聚类关系但不标记去重（所有文档 kept=1）
  --skip-hash-check       跳过单个 Markdown 文件的 output_sha256 校验
  --dry-run               试运行，不创建也不写入 SQLite
  --manifest FILE         输出聚类、去重与入库审计 JSON 清单

常用选项（clean）：
  --corpus-db FILE        目标语料底库路径（默认 data/weimingzi-corpus.sqlite）
  --dry-run               只读预览分类与排除统计，不写入 SQLite
  --report FILE           输出审阅清单（.md 或 .json）

示例：
  npm run ingest -- weimingzi fetch
  npm run ingest -- weimingzi plan
  npm run ingest -- weimingzi run
  npm run ingest -- weimingzi clean --dry-run --report output/weimingzi-clean-report.md
  npm run ingest -- weimingzi clean --report output/weimingzi-clean-report.md
  npm run ingest -- weimingzi status
`;

export async function runIngestCli(args: string[]): Promise<void> {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    console.log(INGEST_HELP);
    return;
  }

  const corpus = args[0]!.toLowerCase();
  if (corpus === "textbook") {
    throw new Error("textbook 语料集的独立入库流程尚未实现（当前仅支持 weimingzi）。");
  }
  if (corpus !== "weimingzi") {
    throw new Error(`未知 ingest 语料集：${args[0]}（可选：weimingzi、textbook）`);
  }

  const rest = args.slice(1);
  if (rest.length === 0 || rest[0] === "-h" || rest[0] === "--help") {
    console.log(INGEST_HELP);
    return;
  }

  const action = rest[0]!.toLowerCase();
  const actionArgs = rest.slice(1);

  if (action === "fetch") {
    const { values } = parseArgs({
      args: actionArgs,
      options: {
        repo: { type: "string" },
        tag: { type: "string" },
        "cache-dir": { type: "string" },
        force: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(INGEST_HELP);
      return;
    }
    const res = await fetchWeimingziReleaseWorkflow({
      repo: values.repo,
      tag: values.tag,
      cacheDir: values["cache-dir"],
      force: values.force,
      onProgress: (msg) => console.error(msg),
    });
    console.log(
      JSON.stringify(
        {
          action: "fetch",
          repo: res.repo,
          tag: res.tag,
          releaseDir: res.releaseDir,
          extractedDir: res.extractedDir,
          dbPath: res.dbPath,
          downloadedAssets: res.downloadedAssets,
          reusedAssets: res.reusedAssets,
          extractedFiles: res.extractedFiles,
          reusedExtraction: res.reusedExtraction,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (action === "plan") {
    const { values } = parseArgs({
      args: actionArgs,
      options: {
        "source-dir": { type: "string" },
        "polished-db": { type: "string" },
        repo: { type: "string" },
        tag: { type: "string" },
        "cache-dir": { type: "string" },
        force: { type: "boolean", default: false },
        groups: { type: "string" },
        statuses: { type: "string" },
        videos: { type: "string" },
        "no-dedup": { type: "boolean", default: false },
        "skip-hash-check": { type: "boolean", default: false },
        manifest: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(INGEST_HELP);
      return;
    }
    const res = await planWeimingziIngestWorkflow({
      sourceDir: values["source-dir"],
      polishedDbPath: values["polished-db"],
      repo: values.repo,
      tag: values.tag,
      cacheDir: values["cache-dir"],
      forceFetch: values.force,
      groups: splitCsvOpt(values.groups),
      statuses: splitCsvOpt(values.statuses),
      videoIds: splitCsvOpt(values.videos),
      dedup: !values["no-dedup"],
      verifySha256: !values["skip-hash-check"],
      manifestOutPath: values.manifest,
      onProgress: (msg) => console.error(msg),
    });
    console.log(
      JSON.stringify(
        {
          action: res.action,
          sourceDir: res.sourceDir,
          ...(res.release ? { release: res.release } : {}),
          stats: res.stats,
          byGroup: res.byGroup,
          byStatus: res.byStatus,
          ...(res.manifestPath ? { manifestPath: res.manifestPath } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (action === "run") {
    const { values } = parseArgs({
      args: actionArgs,
      options: {
        "corpus-db": { type: "string" },
        "source-dir": { type: "string" },
        "polished-db": { type: "string" },
        repo: { type: "string" },
        tag: { type: "string" },
        "cache-dir": { type: "string" },
        force: { type: "boolean", default: false },
        groups: { type: "string" },
        statuses: { type: "string" },
        videos: { type: "string" },
        "no-dedup": { type: "boolean", default: false },
        "skip-hash-check": { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        manifest: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(INGEST_HELP);
      return;
    }
    const res = await runWeimingziIngestWorkflow({
      corpusDbPath: values["corpus-db"],
      sourceDir: values["source-dir"],
      polishedDbPath: values["polished-db"],
      repo: values.repo,
      tag: values.tag,
      cacheDir: values["cache-dir"],
      forceFetch: values.force,
      groups: splitCsvOpt(values.groups),
      statuses: splitCsvOpt(values.statuses),
      videoIds: splitCsvOpt(values.videos),
      dedup: !values["no-dedup"],
      verifySha256: !values["skip-hash-check"],
      dryRun: values["dry-run"],
      manifestOutPath: values.manifest,
      onProgress: (msg) => console.error(msg),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (action === "clean") {
    const { values } = parseArgs({
      args: actionArgs,
      options: {
        "corpus-db": { type: "string" },
        "dry-run": { type: "boolean", default: false },
        report: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(INGEST_HELP);
      return;
    }
    const res = await cleanWeimingziCorpusWorkflow({
      corpusDbPath: values["corpus-db"],
      dryRun: values["dry-run"],
      reportOutPath: values.report,
      onProgress: (msg) => console.error(msg),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (action === "status") {
    const { values } = parseArgs({
      args: actionArgs,
      options: {
        "corpus-db": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(INGEST_HELP);
      return;
    }
    const res = getWeimingziCorpusStatusWorkflow({ corpusDbPath: values["corpus-db"] });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  throw new Error(`未知 ingest weimingzi 动作：${rest[0]}（可选：fetch、plan、run、clean、status）`);
}
