import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parsePositiveInt } from "../shared/cli-helpers.js";
import { protectedDatabaseFiles, resolveAndValidateOutputPlan } from "../shared/output-plan.js";
import { DEFAULT_EVAL_DB, DEFAULT_MAIN_DB, PROJECT_ROOT } from "../shared/paths.js";
import { readPiConfig, sanitizePiConfig, type PiConfig } from "../shared/pi-runner.js";
import { validateConcurrency, validateMaxTurns } from "../shared/schema.js";
import { loadStemBooks } from "../stem/corpus.js";
import type { StemRoleRunner } from "../stem/dialogue.js";
import { createStemRunner } from "../stem/runner.js";
import { StemStore, stemBookSplit } from "../stem/store.js";
import { generateStemBatch } from "../stem/workflow.js";

const HELP = `npm run dm -- stem <status|run|export> --input-dir <教材编译器 output 目录>

  status                 只读查看可用教材、章节索引与整书分区
  run                    生成现实答疑并逐轮审查，通过的对话写入教材库
    --scope both|single|cross  默认 both，单章与同书跨章交替出题
    --split train|dpo          默认 train，test 整书留出
    --book-id ID               限定一本书
    --concurrency N            同时处理的章节任务数，默认 1
    --limit N                  最多尝试 N 个新任务，默认 2
    --max-turns N              最多对话轮数，默认 3，可显式设为 1–20
  export --out <文件.jsonl>  依据当前教材快照导出 train 纯文本对话

  --input-dir 可用 TEXTBOOK_OUTPUT_DIR 设置
  --state-db  默认 input-dir 同级的 data/state.sqlite（只读）
  --db        默认项目的 data/stem.sqlite（run 和 export 使用）`;

export async function runStemCli(args: string[]): Promise<void> {
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return;
  }
  const [command, ...rest] = args;
  if (!["status", "run", "export"].includes(command)) throw new Error(`未知教材命令 ${command}`);
  const string = { type: "string" } as const;
  const definitions: Record<string, typeof string> = {
    "input-dir": string, "state-db": string, db: string,
    ...(command === "run" ? { scope: string, split: string, "book-id": string, "max-turns": string, limit: string, concurrency: string } : {}),
    ...(command === "export" ? { out: string } : {}),
  };
  const { values } = parseArgs({ args: rest, options: definitions });
  const input = values["input-dir"] ?? process.env.TEXTBOOK_OUTPUT_DIR;
  if (!input?.trim()) throw new Error("请用 --input-dir 或 TEXTBOOK_OUTPUT_DIR 指定教材编译器的 output 目录");
  const inputDir = resolve(input);
  const stateDb = resolve(values["state-db"] ?? join(dirname(inputDir), "data", "state.sqlite"));
  const scope = values.scope ?? "both";
  const split = values.split ?? "train";
  if (scope !== "both" && scope !== "single" && scope !== "cross") throw new Error("--scope 可选 both、single、cross");
  if (split !== "train" && split !== "dpo") throw new Error("--split 可选 train、dpo，test 教材整书留出");
  const maxTurns = validateMaxTurns(parsePositiveInt(values["max-turns"], "--max-turns") ?? 3);
  const concurrency = validateConcurrency(parsePositiveInt(values.concurrency, "--concurrency") ?? 1);
  const limit = parsePositiveInt(values.limit, "--limit") ?? 2;
  if (command === "export" && !values.out?.trim()) throw new Error("stem export 需要 --out");
  const books = loadStemBooks(inputDir, stateDb);
  if (command === "status") {
    console.log(JSON.stringify(books.map((book) => ({ bookId: book.bookId, title: book.title, split: stemBookSplit(book.bookId),
      chapters: book.chapters.map((chapter) => chapter.index) })), null, 2));
    return;
  }
  const bookId = values["book-id"];
  if (bookId !== undefined && !books.some((book) => book.bookId === bookId)) throw new Error(`未找到可用教材 ${bookId}`);
  const protectedDbs = protectedDatabaseFiles(stateDb, DEFAULT_MAIN_DB, DEFAULT_EVAL_DB);
  const { db } = resolveAndValidateOutputPlan({ db: values.db ?? join(PROJECT_ROOT, "data", "stem.sqlite") }, protectedDbs, [inputDir]);
  const { out } = resolveAndValidateOutputPlan({ out: values.out }, [...protectedDbs, ...protectedDatabaseFiles(db)], [inputDir]);
  if (command === "export" && !existsSync(db)) throw new Error("教材合成库不存在，请先运行 stem run");
  const store = new StemStore(db);
  try {
    if (command === "export") {
      store.syncCorpus(books);
      const count = store.exportTrain(out!);
      console.log(JSON.stringify({ exported: count, out }));
      return;
    }
    // Resume or a fully held-out selection may require no model calls or credentials.
    let runner: StemRoleRunner | undefined;
    let config: PiConfig | undefined;
    const getConfig = () => config ??= readPiConfig();
    const runRole: StemRoleRunner = (request) => {
      runner ??= createStemRunner(getConfig(), {
        onProgress: event => console.error(JSON.stringify({ stem: event })),
      });
      return runner(request);
    };
    const report = await generateStemBatch(store, books, { bookId, scope, split, maxTurns, limit, concurrency, runRole,
      runIdentity: () => JSON.stringify(sanitizePiConfig(getConfig())) });
    console.log(JSON.stringify(report));
  } finally {
    store.close();
  }
}
