import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hasUnsafeStemContent, type StemBook } from "../src/stem/corpus.js";
import { runStemDialogue, type StemRoleRunner } from "../src/stem/dialogue.js";
import { evaluateExpression, executeLedger, LedgerValidationError } from "../src/stem/ledger.js";
import { stemBookSplit, StemStore } from "../src/stem/store.js";
import { generateStemBatch } from "../src/stem/workflow.js";

const sampleBook: StemBook = {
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

test("STEM ledger evaluates expressions, dependencies, SI unit conversion, reuse, and rejects cycles/incompatible units", () => {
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

test("STEM dialogue runs scenario -> plan -> ledger -> solve -> judge and renders verified placeholders", async () => {
  const runRole: StemRoleRunner = async (req) => {
    switch (req.role) {
      case "scenario":
        return {
          text: JSON.stringify({
            question: "一根水平管道中水的流速为 2 m/s，密度取 1000 kg/m^3，这段流的动压是多少？",
            quantitative: true,
            grounding: [{ chapterIndex: 1, principle: "伯努利方程中的动压项 0.5*rho*v^2" }],
          }),
        };
      case "plan":
        return {
          text: JSON.stringify({
            assumptions: ["不可压缩定常流"],
            entries: [{ id: "q", expression: "0.5 * 1000 * 2^2", unit: "Pa", displayUnit: "kPa", decimals: 2 }],
          }),
        };
      case "solve":
        return {
          text: JSON.stringify({
            answer: "按不可压缩定常流伯努利方程，动压定义为 q = 0.5 * rho * v^2，代入给定流速与密度得到动压为 {{result:q}}。",
          }),
        };
      case "judge":
        return {
          text: JSON.stringify({
            decision: "pass",
            issues: [],
            feedback: "推导清晰且结果准确",
            quantitative: true,
            groundedChapters: [1],
            repair: "prose",
            resultIds: [],
          }),
        };
      case "followup":
        return { text: JSON.stringify({ action: "stop" }) };
    }
  };

  const result = await runStemDialogue({
    book: sampleBook,
    chapterIndexes: [1],
    scope: "single",
    runRole,
    maxTurns: 2,
  });

  assert.equal(result.status, "pass");
  assert.equal(result.messages.length, 2);
  assert.match(result.messages[1].content, /2\.00 kPa/);
  assert.doesNotMatch(result.messages[1].content, /\{\{result:/);
  assert.equal(result.audit.stop, "followup_stop");
});

test("STEM store enforces deterministic split isolation, unsafe topic filter, and persists batch output", async () => {
  assert.equal(hasUnsafeStemContent("利用缓冲区溢出提权"), true);
  assert.equal(hasUnsafeStemContent("计算水管沿程阻力系数"), false);

  // Pick a bookId whose deterministic split is "train"
  let trainBookId = "1001";
  for (let i = 1; i < 200; i++) {
    if (stemBookSplit(String(i)) === "train") {
      trainBookId = String(i);
      break;
    }
  }
  const book: StemBook = { ...sampleBook, bookId: trainBookId };

  const dir = await mkdtemp(join(tmpdir(), "pi-stem-test-"));
  const store = new StemStore(join(dir, "stem.sqlite"));
  try {
    const runRole: StemRoleRunner = async (req) => {
      if (req.role === "scenario") {
        return {
          text: JSON.stringify({
            question: "如果管径减半，定常不可压缩水流在连续性约束下静压会升高还是降低？",
            quantitative: false,
            grounding: [{ chapterIndex: 1, principle: "连续性方程与伯努利方程" }],
          }),
        };
      }
      if (req.role === "solve") {
        return { text: JSON.stringify({ answer: "管径减半使截面流速增大，在忽略粘性损失的水平定常流中静压会降低。" }) };
      }
      if (req.role === "judge") {
        return {
          text: JSON.stringify({
            decision: "pass",
            issues: [],
            feedback: "ok",
            quantitative: false,
            groundedChapters: [1],
            repair: "prose",
            resultIds: [],
          }),
        };
      }
      return { text: JSON.stringify({ action: "stop" }) };
    };

    const summary = await generateStemBatch(store, [book], {
      runRole,
      scope: "single",
      split: "train",
      bookId: trainBookId,
      maxTurns: 1,
      limit: 1,
    });
    assert.equal(summary.attempted, 1);
    assert.equal(summary.passed, 1);

    // Requesting wrong split for an explicit bookId is rejected
    await assert.rejects(
      generateStemBatch(store, [book], {
        runRole,
        scope: "single",
        split: "dpo",
        bookId: trainBookId,
        maxTurns: 1,
        limit: 1,
      }),
      /分区/,
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
