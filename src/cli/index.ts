import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage } from "../shared/schema.js";
import { runCotCli } from "./cot.js";
import { runCptCli } from "./cpt.js";
import { runDpoCli } from "./dpo.js";
import { runEvalCli } from "./eval.js";
import { runIngestCli } from "./ingest.js";
import { runSftCli } from "./sft.js";
import { runStatusCli } from "./status.js";

const ROOT_HELP = `pi-posttrain-loop 命令行入口（<流程> <语料集> <动作>）

6 条独立流程（语料集：weimingzi | textbook）：
  npm run ingest -- <weimingzi|textbook> <动作>  独立语料拉取、防泄漏聚类去重与入库
  npm run cpt -- <weimingzi|textbook> <动作>     CPT 持续预训练语料分层、改写与导出
  npm run sft -- <weimingzi|textbook> <动作>     SFT 数据制作
  npm run cot -- <weimingzi|textbook> <动作>     CoT 脱稿思考链制作
  npm run dpo -- <weimingzi|textbook> <动作>     DPO 偏好数据采样、裁判与导出
  npm run eval -- <weimingzi|textbook> <动作>    Eval 造卷、盲测与对比

全局只读总览：
  npm run status                                 一键查看全部语料与 SQLite 进度

常用示例：
  npm run ingest -- weimingzi fetch
  npm run ingest -- weimingzi run
  npm run ingest -- weimingzi status
  npm run cpt -- weimingzi status
  npm run cpt -- weimingzi tier --stratified --limit 50
  npm run sft -- weimingzi questions --profile medium --limit 10
  npm run sft -- weimingzi dialogue --profile medium --only-unjudged
  npm run sft -- weimingzi export --out output/train.jsonl
  npm run sft -- textbook questions --profile medium --limit 10
  npm run sft -- textbook dialogue --profile medium --only-unjudged
  npm run sft -- textbook export --out output/textbook-train.jsonl
  npm run cot -- weimingzi pilot
  npm run cot -- weimingzi export
  npm run eval -- weimingzi build --limit 10
  npm run eval -- weimingzi evaluate --suite eval-v1 --candidate sft-v1 --out output/eval/sft-v1.md

使用 npm run <ingest|cpt|sft|cot|eval> -- --help 查看各流程详细动作。
`;

export async function runCli(args: string[]): Promise<void> {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    console.log(ROOT_HELP);
    return;
  }

  const group = args[0]!.toLowerCase();
  const rest = args.slice(1);

  if (group === "status") {
    await runStatusCli(rest);
    return;
  }
  if (group === "ingest") {
    await runIngestCli(rest);
    return;
  }
  if (group === "cpt") {
    await runCptCli(rest);
    return;
  }
  if (group === "sft") {
    await runSftCli(rest);
    return;
  }
  if (group === "cot") {
    await runCotCli(rest);
    return;
  }
  if (group === "dpo") {
    await runDpoCli(rest);
    return;
  }
  if (group === "eval") {
    await runEvalCli(rest);
    return;
  }

  throw new Error(`未知流程：${args[0]}（可选：ingest、cpt、sft、cot、dpo、eval、status；使用 --help 查看说明）`);
}

const isEntrypoint = process.argv[1] !== undefined
  && resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isEntrypoint) {
  runCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(`错误：${errorMessage(error)}`);
    if (!process.exitCode) process.exitCode = 1;
  });
}
