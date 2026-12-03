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
