import { parseArgs } from "node:util";
import { parsePositiveInt } from "../shared/cli-helpers.js";
import { validateConcurrency, validateMaxTurns } from "../shared/schema.js";
import {
  exportTextbookWorkflow,
  getTextbookStatus,
  runTextbookWorkflow,
  type ScopeSelection,
} from "../textbook/workflows.js";

const HELP = `npm run sft -- textbook <status|run|export>

  status                         只读查看 textbook.sqlite 中已入库教材、章节索引与任务进度
  run                            消费库内教材生成现实答疑并逐轮审查，通过的对话写入教材库
    --scope both|single|cross    默认 both，单章与同书跨章交替出题
    --book-id ID                 限定一本书
    --concurrency N              同时处理的章节任务数，默认 1
    --limit N                    最多尝试 N 个新任务，默认 2
    --max-turns N                最多对话轮数，默认 3，可显式设为 1–20
    --prompts DIR                覆盖 prompts/textbook/ 目录
  export --out <文件.jsonl>      导出当前教材库已通过的纯文本对话 JSONL

  --db PATH                      默认 data/textbook.sqlite`;

export async function runTextbookCli(args: string[]): Promise<void> {
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return;
  }
  const [command, ...rest] = args;
  if (!["status", "run", "export"].includes(command)) throw new Error(`未知教材命令 ${command}`);
  const string = { type: "string" } as const;
  const definitions: Record<string, typeof string> = {
    db: string,
    ...(command === "run" ? { scope: string, "book-id": string, "max-turns": string, limit: string, concurrency: string, prompts: string } : {}),
    ...(command === "export" ? { out: string } : {}),
  };
  const { values } = parseArgs({ args: rest, options: definitions, strict: true, allowPositionals: false });

  if (command === "status") {
    console.log(JSON.stringify(getTextbookStatus({ dbPath: values.db }), null, 2));
    return;
  }

  if (command === "export") {
    if (!values.out?.trim()) throw new Error("textbook export 需要 --out");
    const report = exportTextbookWorkflow({ dbPath: values.db, outPath: values.out });
    console.log(JSON.stringify(report));
    return;
  }

  const scope = (values.scope ?? "both") as ScopeSelection;
  if (scope !== "both" && scope !== "single" && scope !== "cross") throw new Error("--scope 可选 both、single、cross");
  const maxTurns = validateMaxTurns(parsePositiveInt(values["max-turns"], "--max-turns") ?? 3);
  const concurrency = validateConcurrency(parsePositiveInt(values.concurrency, "--concurrency") ?? 1);
  const limit = parsePositiveInt(values.limit, "--limit") ?? 2;

  const report = await runTextbookWorkflow({
    dbPath: values.db,
    bookId: values["book-id"],
    scope,
    maxTurns,
    limit,
    concurrency,
    promptsDir: values.prompts,
    onProgress: (event) => console.error(JSON.stringify({ textbook: event })),
  });
  console.log(JSON.stringify(report));
}
