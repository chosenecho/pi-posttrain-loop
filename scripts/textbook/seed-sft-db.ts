import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parsePositiveInt } from "../../src/shared/cli-helpers.js";
import { protectedDatabaseFiles, resolveAndValidateOutputPlan } from "../../src/shared/output-plan.js";
import {
  DEFAULT_CPT_DB,
  DEFAULT_EVAL_DB,
  DEFAULT_MAIN_DB,
  DEFAULT_TEXTBOOK_CORPUS_DB,
  DEFAULT_TEXTBOOK_DB,
  DEFAULT_WEIMINGZI_CORPUS_DB,
} from "../../src/shared/paths.js";
import { errorMessage, nonEmpty } from "../../src/shared/schema.js";
import { hasUnsafeTextbookContent, type TextbookBook, type TextbookChapter } from "../../src/textbook/safety.js";
import { TextbookStore } from "../../src/textbook/store.js";

interface SourceBook {
  book_id: number;
  title: string;
  dir_name: string;
  source_sha256: string;
  total_lines: number;
}

interface SourceChapter {
  chapter_index: number;
  title: string;
  summary_markdown: string;
  start_line: number;
  end_line: number;
}

interface SeedTextbookSftOptions {
  ocrRoot: string;
  corpusDbPath?: string;
  sftDbPath?: string;
  bookIds?: readonly number[];
}

function readOcrLines(booksRoot: string, book: SourceBook): string[] {
  try {
    const directory = book.dir_name;
    if (!directory || directory === "." || directory === ".." || /[/\\:]/.test(directory)) {
      throw new Error("dir_name 必须是 OCR 归档中的单级目录名");
    }
    const path = realpathSync(resolve(booksRoot, directory, "document.md"));
    const fromRoot = relative(booksRoot, path);
    if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
      throw new Error("document.md 必须位于 OCR 归档的 books 目录下");
    }
    const bytes = readFileSync(path);
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (hash !== book.source_sha256) {
      throw new Error(`SHA-256 不匹配，预期 ${book.source_sha256}，实际 ${hash}`);
    }
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    // Source coordinates count the trailing empty line when the file ends in LF.
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    if (lines.length !== book.total_lines) {
      throw new Error(`行数不匹配，预期 ${book.total_lines}，实际 ${lines.length}`);
    }
    return lines;
  } catch (error) {
    throw new Error(`教材 ${book.book_id}（${book.dir_name}）的 OCR 校验失败：${errorMessage(error)}`, { cause: error });
  }
}

export function seedTextbookSftDb(options: SeedTextbookSftOptions) {
  const sourcePath = nonEmpty(options.corpusDbPath ?? DEFAULT_TEXTBOOK_CORPUS_DB, "--corpus-db");
  const targetPath = nonEmpty(options.sftDbPath ?? DEFAULT_TEXTBOOK_DB, "--db");
  const booksRoot = realpathSync(resolve(nonEmpty(options.ocrRoot, "--ocr-root"), "books"));
  const { sftDb } = resolveAndValidateOutputPlan({
    sftDb: targetPath,
    wal: `${targetPath}-wal`,
    shm: `${targetPath}-shm`,
    journal: `${targetPath}-journal`,
  }, protectedDatabaseFiles(
    sourcePath,
    DEFAULT_TEXTBOOK_CORPUS_DB,
    DEFAULT_WEIMINGZI_CORPUS_DB,
    DEFAULT_MAIN_DB,
    DEFAULT_CPT_DB,
    DEFAULT_EVAL_DB,
  ), [booksRoot]);
  const corpusDb = resolve(sourcePath);
  const requestedIds = new Set(options.bookIds);
  const targeted = requestedIds.size > 0;

  const source = new DatabaseSync(corpusDb, { readOnly: true });
  try {
    source.exec("BEGIN");
    const allBooks = source.prepare(`
      SELECT book_id, title, dir_name, source_sha256, total_lines FROM books ORDER BY book_id
    `).all() as unknown as SourceBook[];
    const selectedBooks = targeted ? allBooks.filter((book) => requestedIds.has(book.book_id)) : allBooks;
    if (targeted && selectedBooks.length !== requestedIds.size) {
      const selectedIds = new Set(selectedBooks.map((book) => book.book_id));
      const missingIds = [...requestedIds].filter((id) => !selectedIds.has(id));
      throw new Error(`语料底库中没有这些教材 ID：${missingIds.join(", ")}`);
    }
    if (!selectedBooks.length) throw new Error("语料底库没有可选教材");

    const selectChapters = source.prepare(`
      SELECT chapter_index, title, summary_markdown, start_line, end_line
      FROM chapters WHERE book_id = ? ORDER BY chapter_index
    `);
    const stats = { filteredBooks: 0, filteredChapters: 0, writtenBooks: 0, activeBooks: 0, writtenChapters: 0 };

    function* preparedBooks(): Generator<TextbookBook> {
      for (const book of selectedBooks) {
        const title = nonEmpty(book.title, "book.title");
        const excludedBook = hasUnsafeTextbookContent(title);
        const lines = readOcrLines(booksRoot, book);
        const chapters: TextbookChapter[] = [];
        for (const row of selectChapters.iterate(book.book_id) as Iterable<unknown> as Iterable<SourceChapter>) {
          const { chapter_index: index, start_line: startLine, end_line: endLine } = row;
          const label = `${book.book_id}/${index}`;
          if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
              startLine < 1 || endLine < startLine || endLine > lines.length) {
            throw new Error(`章节 ${label} 的行范围 ${startLine}–${endLine} 超出 OCR 范围 1–${lines.length}`);
          }
          const chapterTitle = nonEmpty(row.title, `chapter.title (${label})`);
          const summary = nonEmpty(row.summary_markdown, `chapter.summary (${label})`);
          if (excludedBook || hasUnsafeTextbookContent(chapterTitle) || hasUnsafeTextbookContent(summary)) {
            stats.filteredChapters++;
            continue;
          }
          chapters.push({ index, title: chapterTitle, summary, startLine, endLine,
            fullText: lines.slice(startLine - 1, endLine).join("\n") });
        }
        if (excludedBook) {
          stats.filteredBooks++;
          continue;
        }
        if (chapters.length) stats.activeBooks++;
        stats.writtenBooks++;
        stats.writtenChapters += chapters.length;
        yield { bookId: String(book.book_id), title, sourceSha256: book.source_sha256, chapters };
      }
    }

    const store = new TextbookStore(sftDb);
    try {
      if (targeted) {
        for (const book of preparedBooks()) store.upsertBook(book);
      } else {
        store.syncBooks(preparedBooks());
      }
    } finally {
      store.close();
    }
    return { corpusDb, sftDb, ocrRoot: resolve(options.ocrRoot), targeted, selectedBooks: selectedBooks.length, ...stats };
  } finally {
    source.close();
  }
}

const HELP = `教材 SFT 语料入库脚本

用法：
  npx tsx scripts/textbook/seed-sft-db.ts --ocr-root DIR [选项]

选项：
  --ocr-root DIR       OCR 归档根目录，包含 books/<dir_name>/document.md（必填）
  --corpus-db FILE     来源语料底库（默认 data/textbook/textbook-corpus.sqlite）
  --db FILE            目标 SFT 库（默认 data/textbook.sqlite）
  --book-id ID         可重复。指定时逐本写入，其余教材继续保留；省略时同步全库
  -h, --help           显示帮助
`;

function main(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: {
      "ocr-root": { type: "string" },
      "corpus-db": { type: "string" },
      db: { type: "string" },
      "book-id": { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) {
    console.log(HELP);
    return;
  }
  if (!values["ocr-root"]?.trim()) throw new Error("缺少必填参数 --ocr-root DIR");
  const bookIds = values["book-id"]?.map((id) => parsePositiveInt(id, "--book-id")!);
  const result = seedTextbookSftDb({
    ocrRoot: values["ocr-root"],
    corpusDbPath: values["corpus-db"],
    sftDbPath: values.db,
    bookIds,
  });
  console.log(JSON.stringify(result, null, 2));
}

const isEntrypoint = process.argv[1] !== undefined &&
  resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isEntrypoint) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`错误：${errorMessage(error)}`);
    process.exitCode = 1;
  }
}
