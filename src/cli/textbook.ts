import { parseArgs } from "node:util";
import { parsePositiveInt } from "../shared/cli-helpers.js";
import { validateConcurrency, validateMaxTurns } from "../shared/schema.js";
import { parseTextbookProfile } from "../textbook/question-gen.js";
import {
  DEFAULT_TEXTBOOK_QUESTIONS_LIMIT,
  runTextbookDialogueWorkflow,
  runTextbookQuestionsWorkflow,
} from "../textbook/staged-workflows.js";
import {
  exportTextbookWorkflow,
  getTextbookStatus,
  runTextbookWorkflow,
  type ScopeSelection,
} from "../textbook/workflows.js";

const HELP = `npm run sft -- textbook <status|questions|dialogue|export>

  status                         只读查看教材与各 profile 的出题和审查进度
  questions                      根据章节摘要出题并写入题库
    --limit N                    最多尝试 N 组未出题章节，默认 ${DEFAULT_TEXTBOOK_QUESTIONS_LIMIT}
    --book-id ID                 限定一本书
  dialogue                       从题库载入问题，生成并审查教材问答
    --only-unjudged              仅处理尚未审查的题目
    --limit N                    限制本次处理的题数，默认处理所有符合条件的题目
  export --out <文件.jsonl>      导出已通过审查的纯文本对话 JSONL

  questions 与 dialogue 共用选项
    --profile short|medium|long  默认 medium
    --concurrency N              默认 1
    --prompts DIR                覆盖 prompts/textbook/ 目录
  --db PATH                      默认 data/textbook.sqlite`;

const STRING = { type: "string" } as const;
const STAGE_OPTIONS = { db: STRING, profile: STRING, limit: STRING, concurrency: STRING, prompts: STRING };

function stageOptions(values: Partial<Record<keyof typeof STAGE_OPTIONS, string>>) {
  return {
    dbPath: values.db,
    profile: parseTextbookProfile(values.profile),
    limit: parsePositiveInt(values.limit, "--limit"),
    concurrency: parsePositiveInt(values.concurrency, "--concurrency"),
    promptsDir: values.prompts,
  };
}

export async function runTextbookCli(args: string[]): Promise<void> {
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return;
  }
  const [command, ...rest] = args;
  if (!["status", "questions", "dialogue", "run", "export"].includes(command)) throw new Error(`未知教材命令 ${command}`);
  const parser = { args: rest, strict: true, allowPositionals: false } as const;
  if (command === "questions") {
    const { values } = parseArgs({ ...parser, options: { ...STAGE_OPTIONS, "book-id": STRING } });
    const report = await runTextbookQuestionsWorkflow({ ...stageOptions(values), bookId: values["book-id"] });
    console.log(JSON.stringify(report));
    if (report.failed > 0) process.exitCode = 1;
    return;
  }
  if (command === "dialogue") {
    const { values } = parseArgs({ ...parser, options: { ...STAGE_OPTIONS, "only-unjudged": { type: "boolean" } } });
    const report = await runTextbookDialogueWorkflow({ ...stageOptions(values), onlyUnjudged: values["only-unjudged"] });
    console.log(JSON.stringify(report));
    if (report.failed > 0) process.exitCode = 1;
    return;
  }

  const definitions: Record<string, typeof STRING> = {
    db: STRING,
    ...(command === "run" ? { scope: STRING, "book-id": STRING, "max-turns": STRING, limit: STRING, concurrency: STRING, prompts: STRING } : {}),
    ...(command === "export" ? { out: STRING } : {}),
  };
  const { values } = parseArgs({ ...parser, options: definitions });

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
