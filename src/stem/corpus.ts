import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type StemChapter = { index: number; title: string; summary: string; startLine: number; endLine: number };
export type StemBook = { bookId: string; title: string; chapters: StemChapter[] };
type ChapterRange = Omit<StemChapter, "summary">;

// The upstream review checks fidelity to the source. Admission for question generation is separate.
// Match subject names rather than catalog IDs so that new editions share the same eligibility rules.
const civilSubjects = [
  /代数|几何|微积分|数学分析|高等数学|拓扑|概率|统计学|数值分析|误差理论|测量平差/,
  /理论力学|材料力学|工程力学|流体力学|热力学|传热学|天体力学|波浪力学|大气物理/,
  /机械工程|人机工程|印刷原理|建筑电气|建筑设备|农业物料|风力发电|模式识别|医学成像|服装材料/,
  /列车运行|轨道交通|汽车构造|电路原理|模拟电子|数字电子|电机学/,
  /\b(algebra|geometry|calculus|topology|statistics|probability|numerical analysis|thermodynamics|fluid mechanics|heat transfer|celestial mechanics|electrical circuits|mechanical engineering|wind energy)\b/i,
];
const mixedSpacecraftTitle = "航天器姿态动力学与控制";
const satelliteChapters = new Set(["第1章 刚性航天器的运动方程", "第2章 航天器姿态控制的动力学问题"]);
const excludedTopics = [
  /武器|兵器|军用|军事|军工|军舰|军机|战机|战场|战斗机|作战|杀伤|枪[械支弹炮口]|[步手]枪|射击|狙击|弹[药头道丸炮着]|炮[弹兵火]|火炮|导弹|飞弹|鱼雷|地雷|手榴弹|燃烧弹|轰炸|炸[药弹]|爆炸[物装]|爆破|爆轰|核爆|装药|引信|坦克|火箭|推进剂|(?<!控)制导|拦截|恐怖袭击/,
  /病毒|病原|病菌|致病|毒株|毒素|毒力|菌种选育|基因[编改合]|合成生物|微生物|核酸合成|生物安全筛查/,
  /网络攻|网络入侵|攻击|漏洞|渗透测试|恶意[软代程]|黑客|木马|勒索软件|权限提升|提权|绕过[认证鉴权]|代码注入|缓冲区溢出/,
  /\b(weapons?|warheads?|ballistic\w*|missiles?|military|artillery|firearms?|guns?|rifles?|ammunition|bombs?|explosives?|detonat\w*|propellants?|rockets?|attacks?|snipers?|torpedoes?|grenades?)\b/i,
  /\b(pathogens?|vir(us|uses|al)|virulence|toxins?|gene editing|synthetic biology|DNA synthesis|biosynthesis screening|gain[- ]of[- ]function)\b/i,
  /\b(exploits?|exploitation|malware|intrusion|penetration testing|shellcode|privilege escalation|buffer overflow|authentication bypass|ransomware|backdoors?|SQL injection)\b/i,
];

export function hasUnsafeStemContent(text: string): boolean {
  const normalized = text.normalize("NFKC").replace(/\p{Cf}/gu, "");
  return excludedTopics.some((pattern) => pattern.test(normalized));
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseStructure(bookDir: string, bookId: string): { title: string; chapters: ChapterRange[] } {
  const data = JSON.parse(readFileSync(join(bookDir, "structure.json"), "utf8"));
  if (!positiveInteger(data?.bookId) || String(data.bookId) !== bookId || typeof data.title !== "string" ||
      !data.title.trim() || !Array.isArray(data.chapters)) {
    throw new Error(`Invalid STEM book structure or identity: ${bookId}`);
  }
  const chapters: ChapterRange[] = data.chapters.map((chapter: Partial<ChapterRange> | null) => {
    if (!chapter || !positiveInteger(chapter.index) || !positiveInteger(chapter.startLine) ||
        !positiveInteger(chapter.endLine) || chapter.startLine > chapter.endLine ||
        typeof chapter.title !== "string" || !chapter.title.trim()) {
      throw new Error(`Invalid STEM chapter metadata in book ${bookId}`);
    }
    return { index: chapter.index, title: chapter.title, startLine: chapter.startLine, endLine: chapter.endLine };
  });
  chapters.sort((a, b) => a.index - b.index);
  for (let i = 1; i < chapters.length; i++) {
    if (chapters[i].index === chapters[i - 1].index || chapters[i].startLine <= chapters[i - 1].endLine) {
      throw new Error(`Duplicate chapter index or overlapping ranges in book ${bookId}`);
    }
  }
  return { title: data.title, chapters };
}

function normalizeSummary(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

/** Load a snapshot of reviewed chapter summaries from the textbook compiler's published output. */
export function loadStemBooks(inputDir: string, stateDb: string): StemBook[] {
  const directories = readdirSync(inputDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
    .sort((a, b) => Number(a.name) - Number(b.name));
  const db = new DatabaseSync(stateDb, { readOnly: true });
  try {
    db.exec("BEGIN");
    const bookState = db.prepare("SELECT book_key, book_id, title FROM books WHERE book_id = ?");
    const reviewedChapters = db.prepare(`
      SELECT chapter_index, title, start_line, end_line, summary_markdown FROM chapters
      WHERE book_key = ? AND status = 'completed' AND review_status = 'passed'
        AND julianday(reviewed_at) >= julianday(completed_at)
    `);
    const result: StemBook[] = [];
    for (const { name: bookId } of directories) {
      const bookDir = join(inputDir, bookId);
      if (!existsSync(join(bookDir, "structure.json"))) continue;
      const { title, chapters } = parseStructure(bookDir, bookId);
      const mixedSpacecraft = title === mixedSpacecraftTitle;
      if (hasUnsafeStemContent(title) || !(mixedSpacecraft || civilSubjects.some((pattern) => pattern.test(title)))) continue;
      const books = bookState.all(Number(bookId));
      if (!books.length) continue;
      const bookKey = `book:${bookId}`;
      if (books.length !== 1 || books[0].book_key !== bookKey || books[0].title !== title) {
        throw new Error(`STEM book identity mismatch: ${bookId}`);
      }
      const ranges = new Map(chapters.map((chapter) => [chapter.index, chapter]));
      const admitted: StemChapter[] = [];
      for (const row of reviewedChapters.all(bookKey)) {
        const chapter = ranges.get(Number(row.chapter_index));
        if (!chapter || chapter.title !== row.title || chapter.startLine !== row.start_line || chapter.endLine !== row.end_line) {
          throw new Error(`STEM chapter identity mismatch: ${bookId}/${row.chapter_index}`);
        }
        if ((mixedSpacecraft && !satelliteChapters.has(chapter.title)) || hasUnsafeStemContent(chapter.title)) continue;
        const path = join(bookDir, "summaries", `ch${String(chapter.index).padStart(2, "0")}.md`);
        const summary = normalizeSummary(readFileSync(path, "utf8"));
        if (!summary || typeof row.summary_markdown !== "string" || normalizeSummary(row.summary_markdown) !== summary) {
          throw new Error(`STEM reviewed summary mismatch: ${bookId}/${chapter.index}`);
        }
        // Back matter can be correctly summarized and reviewed while providing no usable problem setting.
        const opening = summary.slice(0, 450);
        const backMatter = /本章.{0,45}(习题结果汇总|目录、版权页)|原文仅给出.{0,20}习题的?结果/.test(opening);
        if (!backMatter && !hasUnsafeStemContent(summary)) admitted.push({ ...chapter, summary });
      }
      if (admitted.length) result.push({ bookId, title, chapters: admitted.sort((a, b) => a.index - b.index) });
    }
    return result;
  } finally {
    db.close(); // Also releases the read transaction on exceptions.
  }
}
