import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PiClient } from "../src/engine/index.js";
import { runTextbookDialogue } from "../src/textbook/dialogue.js";
import { evaluateExpression, executeLedger, LedgerValidationError } from "../src/textbook/ledger.js";
import { hasUnsafeTextbookContent, type TextbookBook } from "../src/textbook/safety.js";
import { TextbookStore } from "../src/textbook/store.js";
import { runTextbookDialogueWorkflow, runTextbookQuestionsWorkflow } from "../src/textbook/staged-workflows.js";
import { exportTextbookWorkflow, getTextbookStatus, runTextbookWorkflow } from "../src/textbook/workflows.js";

const sampleBook: TextbookBook = {
  bookId: "1001",
  title: "工程流体力学",
  chapters: [
    {
      index: 1,
      title: "伯努利方程与管道流动",
      summary: "定常不可压缩无粘流沿流线满足 p + 0.5 * rho * v^2 + rho * g * z = 常数；截面积收缩使流速升高、静压下降。",
      startLine: 1,
      endLine: 40,
    },
    {
      index: 2,
      title: "粘性阻力与雷诺数",
      summary: "管流雷诺数 Re = rho * v * D / mu，层流沿程阻力系数 lambda = 64 / Re。",
      startLine: 41,
      endLine: 80,
    },
  ],
};

test("TEXTBOOK ledger evaluates expressions, dependencies, SI unit conversion, reuse, and rejects cycles/incompatible units", () => {
  assert.equal(evaluateExpression("-2^2 + sqrt(9) * 2"), 2);

  const first = executeLedger({
    entries: [
      { id: "velocity", expression: "4 / 2", unit: "m/s", displayUnit: "m/s", decimals: 2 },
      { id: "dyn_pressure", expression: "0.5 * 1000 * @velocity^2", unit: "Pa", displayUnit: "kPa", decimals: 3 },
    ],
  });
  assert.equal(first[0].value, 2);
  assert.equal(first[0].text, "2.00 m/s");
  assert.equal(first[1].value, 2000);
  assert.equal(first[1].displayValue, 2);
  assert.equal(first[1].text, "2.000 kPa");
  assert.equal(first[1].reused, false);

  const [inductance] = executeLedger({ entries: [
    { id: "inductance", expression: "0.01", unit: "Ω*s", displayUnit: "mH", decimals: 1 },
  ] });
  assert.equal(inductance.text, "10.0 mH");

  const second = executeLedger(
    {
      entries: [
        { id: "velocity", expression: "4 / 2", unit: "m/s", displayUnit: "m/s", decimals: 2 },
        { id: "dyn_pressure", expression: "0.5 * 1000 * @velocity^2", unit: "Pa", displayUnit: "kPa", decimals: 3 },
      ],
    },
    first,
  );
  assert.equal(second[0].reused, true);
  assert.equal(second[1].reused, true);

  assert.throws(
    () => executeLedger({ entries: [{ id: "a", expression: "@b + 1", unit: "1" }, { id: "b", expression: "@a + 1", unit: "1" }] }),
    (err: unknown) => err instanceof LedgerValidationError && err.issues[0]?.code === "cyclic_reference",
  );
  assert.throws(
    () => executeLedger({ entries: [{ id: "bad", expression: "1 + 2", unit: "m", displayUnit: "s" }] }),
    (err: unknown) => err instanceof LedgerValidationError && err.issues[0]?.code === "incompatible_units",
  );
});

test("TEXTBOOK dialogue runs scenario -> plan -> ledger -> solve -> judge and renders verified placeholders", async () => {
  const client: PiClient = {
    async execute(req) {
      let text: string;
      switch (req.roleId) {
        case "textbook.scenario":
          text = JSON.stringify({
            question: "一根水平管道中水的流速为 2 m/s，密度取 1000 kg/m^3，这段流的动压是多少？",
            quantitative: true,
            grounding: [{ chapterIndex: 1, principle: "伯努利方程中的动压项 0.5*rho*v^2" }],
          });
          break;
        case "textbook.plan":
          text = JSON.stringify({
            assumptions: ["不可压缩定常流"],
            entries: [{ id: "q", expression: "0.5 * 1000 * 2^2", unit: "Pa", displayUnit: "kPa", decimals: 2 }],
          });
          break;
        case "textbook.solve":
          text = JSON.stringify({
            answer: "按不可压缩定常流伯努利方程，动压定义为 q = 0.5 * rho * v^2，代入给定流速与密度得到动压为 {{result:q}}。",
          });
          break;
        case "textbook.judge":
          text = JSON.stringify({
            decision: "pass",
            issues: [],
            feedback: "推导清晰且结果准确",
            quantitative: true,
            groundedChapters: [1],
            repair: "prose",
            resultIds: [],
          });
          break;
        default:
          text = JSON.stringify({ action: "stop" });
      }
      return { text, toolSteps: [], toolAttempts: [], durationMs: 0 };
    },
  };

  const result = await runTextbookDialogue({
    book: sampleBook,
    chapterIndexes: [1],
    scope: "single",
    client,
    maxTurns: 2,
  });

  assert.equal(result.status, "pass");
  assert.equal(result.messages.length, 2);
  assert.match(result.messages[1].content, /2\.00 kPa/);
  assert.doesNotMatch(result.messages[1].content, /\{\{result:/);
  assert.equal(result.audit.stop, "followup_stop");
});

test("TEXTBOOK pure DB workflows enforce unsafe topic filter, run over pre-ingested books, report status, and export JSONL", async () => {
  assert.equal(hasUnsafeTextbookContent("利用缓冲区溢出提权"), true);
  assert.equal(hasUnsafeTextbookContent("计算水管沿程阻力系数"), false);

  const dir = await mkdtemp(join(tmpdir(), "pi-textbook-test-"));
  const dbPath = join(dir, "textbook.sqlite");
  const outPath = join(dir, "train.jsonl");
  try {
    const seedStore = new TextbookStore(dbPath);
    try {
      seedStore.upsertBook(sampleBook);
      assert.throws(
        () => seedStore.upsertBook({ ...sampleBook, bookId: "9999", title: "恶意代码与网络攻击指南" }),
        /textbook_unsafe_book/,
      );
    } finally {
      seedStore.close();
    }

    const beforeStatus = getTextbookStatus({ dbPath });
    assert.equal(beforeStatus.activeBooks, 1);
    assert.equal(beforeStatus.completedTasks, 0);

    const client: PiClient = {
      async execute(req) {
        let text: string;
        if (req.roleId === "textbook.scenario") {
          text = JSON.stringify({
            question: "如果管径减半，定常不可压缩水流在连续性约束下静压会升高还是降低？",
            quantitative: false,
            grounding: [{ chapterIndex: 1, principle: "连续性方程与伯努利方程" }],
          });
        } else if (req.roleId === "textbook.solve") {
          text = JSON.stringify({ answer: "管径减半使截面流速增大，在忽略粘性损失的水平定常流中静压会降低。" });
        } else if (req.roleId === "textbook.judge") {
          text = JSON.stringify({
            decision: "pass",
            issues: [],
            feedback: "ok",
            quantitative: false,
            groundedChapters: [1],
            repair: "prose",
            resultIds: [],
          });
        } else {
          text = JSON.stringify({ action: "stop" });
        }
        return { text, toolSteps: [], toolAttempts: [], durationMs: 0 };
      },
    };

    const summary = await runTextbookWorkflow({
      dbPath,
      client,
      scope: "single",
      bookId: sampleBook.bookId,
      maxTurns: 1,
      limit: 1,
    });
    assert.equal(summary.attempted, 1);
    assert.equal(summary.passed, 1);

    const afterStatus = getTextbookStatus({ dbPath });
    assert.equal(afterStatus.completedTasks, 1);

    const exp = exportTextbookWorkflow({ dbPath, outPath });
    assert.equal(exp.exported, 1);
    const lines = (await readFile(outPath, "utf8")).trim().split("\n");
    assert.equal(lines.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("TEXTBOOK staged workflows isolate OCR, persist independent reads, and export only reviewed answers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-textbook-staged-"));
  const dbPath = join(dir, "textbook.sqlite");
  const outPath = join(dir, "train.jsonl");
  const ocr = "现场检查先确认压力表零点与取压口状态。";
  const question = "某工厂发现管道收缩段的静压测量结果与预期相反。流量保持稳定，压力表刚更换，现场观察到取压管出现积液。在维持运行的约束下，应优先核对哪些测量条件，并如何区分堵塞、取压误差与真实的流态变化？";
  const answer = "先核对压力表零点，再检查取压口是否堵塞。确认测量可信后，对比同一流量下的上下游静压。";
  try {
    const seedStore = new TextbookStore(dbPath);
    try {
      seedStore.upsertBook({ ...sampleBook, chapters: [{ ...sampleBook.chapters[0], fullText: ocr }] });
    } finally {
      seedStore.close();
    }

    let readerCalls = 0;
    let judgeCalls = 0;
    const client: PiClient = {
      async execute(req) {
        assert.doesNotMatch(JSON.stringify(req.input), /现场检查先确认压力表零点/);
        let payload;
        if (req.roleId === "textbook.question") {
          assert.equal(req.tools, undefined);
          assert.ok(typeof req.input.skill === "string");
          assert.match(req.input.skill, /^# 教材出题要求/);
          assert.doesNotMatch(req.systemPrompt ?? "", /## 四类提问切口/);
          payload = { action: "question", question, quantitative: false,
            anchors: [{ chapterIndex: 1, quote: "截面积收缩使流速升高、静压下降" }] };
        } else {
          assert.ok(Array.isArray(req.tools));
          const reader = req.tools[0];
          assert.equal(reader.name, "read_chapter_ocr");
          const match = await reader.execute("match", { chapterIndex: 1, query: "压力表" });
          assert.deepEqual(match.details, { chapterIndex: 1, matches: [{ offset: 7, line: 1 }] });
          await assert.rejects(reader.execute("out-of-scope", { chapterIndex: 2, start: 0, end: 1 }), /选定章节/);
          const result = await reader.execute("slice", { chapterIndex: 1, start: 0, end: ocr.length });
          assert.deepEqual(result.content, [{ type: "text", text: ocr }]);
          readerCalls++;
          assert.ok(typeof req.input.skill === "string");
          assert.doesNotMatch(req.systemPrompt ?? "", /## (原文核对|验收维度)/);
          if (req.roleId === "textbook.question.solve") {
            assert.match(req.input.skill, /^# 教材作答要求/);
            payload = { answer: req.input.revision ? answer : "先确认静压达到 123 Pa。" };
          } else {
            assert.equal(req.roleId, "textbook.question.judge");
            assert.match(req.input.skill, /^# 教材质检验收标准/);
            assert.equal(req.input.answer, answer);
            assert.equal(req.input.ocrReads, undefined);
            const passed = ++judgeCalls === 4;
            payload = { decision: passed ? "pass" : "revise", issues: [],
              feedback: passed ? "可复核" : "请补充现场核对步骤", quantitative: false,
              groundedChapters: [1], repair: "prose", resultIds: [] };
          }
        }
        return { text: JSON.stringify(payload), toolSteps: [], toolAttempts: [], durationMs: 0 };
      },
    };
    const options = { dbPath, profile: "medium" as const, client };
    assert.equal((await runTextbookQuestionsWorkflow({ ...options, limit: 1 })).saved, 1);
    assert.equal((await runTextbookQuestionsWorkflow({ ...options, limit: 1 })).attempted, 0);
    assert.equal(exportTextbookWorkflow({ dbPath, outPath }).exported, 0);
    assert.equal((await runTextbookDialogueWorkflow({ ...options, onlyUnjudged: true })).passed, 1);
    assert.equal((await runTextbookDialogueWorkflow({ ...options, onlyUnjudged: true })).attempted, 0);
    assert.equal(judgeCalls, 4);
    assert.equal(readerCalls, 9);
    assert.deepEqual(getTextbookStatus({ dbPath }).profiles[1],
      { profile: "medium", total: 1, unjudged: 0, passed: 1, dropped: 0 });
    assert.equal(exportTextbookWorkflow({ dbPath, outPath }).exported, 1);
    assert.deepEqual(JSON.parse(await readFile(outPath, "utf8")),
      { messages: [{ role: "user", content: question }, { role: "assistant", content: answer }] });

    assert.equal((await runTextbookDialogueWorkflow(options)).dropped, 1);
    assert.equal(judgeCalls, 8);
    assert.equal(readerCalls, 18);
    assert.equal(exportTextbookWorkflow({ dbPath, outPath }).exported, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
