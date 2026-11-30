import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DataMakerStore } from "../src/synth/store/index.js";
import { ReasoningStore } from "../src/reasoning/store.js";
import { buildExportManifest, buildReasoningExportDataset, formatReasoningJsonl, formatReviewMarkdown, REASONING_TRAINING_PROJECTION_VERSION } from "../src/reasoning/export.js";
import type { ToolStep } from "../src/shared/types.js";
import { storeConnection } from "./fixtures/store-connection.js";

const answers = ["首轮短答案", "中".repeat(500), "末轮短答案"];
const searchStep: ToolStep = {
  stepNo: 1, toolName: "web_search", arguments: { query: "固定检索" },
  toolOutput: "固定来源", preCallThought: "先查来源",
};

async function fixture(t: TestContext, turnCount = 2, withTools = false, multipleSources = false, toolSteps = [searchStep]) {
  const dir = await mkdtemp(join(tmpdir(), "reasoning-complete-export-"));
  const path = join(dir, "test.sqlite");
  const synth = new DataMakerStore(path);
  const material = synth.upsertMaterial({ videoId: "BV_COMPLETE", content: "固定原文" });
  const questionId = synth.insertQuestion({ materialId: material.id, question: "问题1" }).record.id;
  synth.close();
  const addDialogue = (label: string) => {
    const synth = new DataMakerStore(path);
    const runId = synth.createRun({
      kind: "answer_judge", maxAttempts: 1, maxTurns: turnCount,
      config: { profile: "standard" }, prompts: {}, skills: [], exportPolicy: { training_enabled: true },
    });
    const itemId = synth.createRunItems(runId, [questionId]).get(questionId)!;
    synth.startRunItem(itemId);
    for (let turnNo = 1; turnNo <= turnCount; turnNo++) {
      const turnId = synth.createTurn({ runItemId: itemId, turnNo, ...(turnNo > 1 ? { userContent: `问题${turnNo}` } : {}) });
      const attemptId = synth.startAttempt({ turnId, attemptNo: 1 });
      synth.recordAttemptAnswer(attemptId, label + answers[turnNo - 1]);
      if (withTools && turnNo === 1) synth.recordAttemptToolSteps(attemptId, toolSteps);
      const judgeCallId = synth.startModelCall({ runId, role: "judge", turnId, attemptId, inputRefs: {} });
      synth.commitJudgeOutcome({
        runItemId: itemId, turnId, turnNo, attemptId, judgeCallId,
        judgeOutputText: '{"decision":"pass","issues":[],"feedback":""}',
        review: { decision: "pass", issues: [], feedback: "" },
        isFinalTurn: turnNo === turnCount, exhaustedBudget: false,
      });
    }
    synth.finishRun(runId, "completed");
    synth.close();
    return runId;
  };
  const sourceRunId = addDialogue("");
  const latestSourceRunId = multipleSources ? addDialogue("新版") : sourceRunId;
  const store = new ReasoningStore(path);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const addTraces = () => {
    const runId = store.createReasoningRun({ writerModel: "fixture", judgeModel: null, config: {}, prompts: {}, skills: [] });
    const turns = store.queryCandidateTurns({ runIds: [sourceRunId], allFormal: false });
    if (multipleSources) turns.push(...store.queryCandidateTurns({ runIds: [latestSourceRunId], allFormal: false }));
    for (const turn of turns) {
      const traceId = store.startTrace({ reasoningRunId: runId, ...turn });
      store.completeTrace(traceId, {
        status: "completed", decision: "pass", rewriteCount: 0, reasoning: `思考${turn.turnNo}`,
        checks: null, rawOutput: "ok",
      });
    }
    store.finishReasoningRun(runId, "completed");
    return runId;
  };
  const reasoningRunId = addTraces();
  return { store, sourceRunId, latestSourceRunId, reasoningRunId };
}

test("complete dialogue tiers select by the final answer and retain both short and medium turns", async (t) => {
  const { store } = await fixture(t);
  // Stored trace metadata does not override answer-derived length tiers.
  storeConnection(store).prepare("UPDATE reasoning_traces SET length_tier = 'short'").run();
  const medium = buildReasoningExportDataset(store, { expandTurns: false, tiers: ["medium"], format: "reasoning_content" });
  assert.equal(medium.train.length, 1);
  assert.deepEqual(medium.train[0].sample.messages, [
    { role: "user", content: "问题1" },
    { role: "assistant", content: answers[0], reasoning_content: "思考1" },
    { role: "user", content: "问题2" },
    { role: "assistant", content: answers[1], reasoning_content: "思考2" },
  ]);
  const short = buildReasoningExportDataset(store, { expandTurns: false, tiers: ["short"] });
  assert.equal(short.train.length, 0);
  assert.equal(short.skippedMissingTurns, 0);
});

test("complete dialogue counts distinguish tier exclusions from missing turns and traces", async (t) => {
  const { store } = await fixture(t, 3);
  const tierExcluded = buildReasoningExportDataset(store, { expandTurns: false, tiers: ["medium"] });
  assert.equal(tierExcluded.train.length, 0);
  assert.equal(tierExcluded.skippedTierDialogues, 1);
  assert.equal(tierExcluded.skippedIncompleteDialogues, 0);
  assert.equal(tierExcluded.skippedMissingTurns, 0);
  // Deliberately corrupt persisted state to reproduce legacy/incomplete result rows.
  const db = storeConnection(store);
  db.exec("DROP TRIGGER trg_turns_validate_update");
  for (const turnNo of [1, 2, 3]) {
    db.prepare("UPDATE turns SET status = 'interrupted', passed_attempt_id = NULL WHERE turn_no = ?").run(turnNo);
    const missing = buildReasoningExportDataset(store, { expandTurns: false });
    assert.equal(missing.train.length, 0, `missing turn ${turnNo}`);
    assert.equal(missing.skippedIncompleteDialogues, 1);
    assert.equal(missing.skippedDialogues, 1);
    assert.equal(missing.skippedMissingTurns, 1);
    assert.equal(missing.skippedTierDialogues, 0);
    db.prepare("UPDATE turns SET status = 'pass', passed_attempt_id = (SELECT id FROM attempts WHERE turn_id = turns.id ORDER BY id DESC LIMIT 1) WHERE turn_no = ?").run(turnNo);
    db.prepare("UPDATE reasoning_traces SET decision = 'drop' WHERE turn_no = ?").run(turnNo);
    const missingTrace = buildReasoningExportDataset(store, { expandTurns: false });
    assert.equal(missingTrace.train.length, 0, `missing trace ${turnNo}`);
    assert.equal(missingTrace.skippedIncompleteDialogues, 1);
    assert.equal(missingTrace.skippedMissingTurns, 1);
    db.prepare("UPDATE reasoning_traces SET decision = 'pass' WHERE turn_no = ?").run(turnNo);
  }
  db.prepare("UPDATE turns SET turn_no = 4 WHERE turn_no = 2").run();
  const gap = buildReasoningExportDataset(store, { expandTurns: false });
  assert.equal(gap.train.length, 0, "matching row count still requires exact 1..turnCount");
  assert.equal(gap.skippedIncompleteDialogues, 1);
  assert.equal(gap.skippedMissingTurns, 1);
  db.prepare("UPDATE turns SET turn_no = 2 WHERE turn_no = 4").run();
  db.prepare("UPDATE reasoning_traces SET reasoning = NULL, decision = 'drop' WHERE turn_no = 2").run();
  const incomplete = buildReasoningExportDataset(store, { expandTurns: false });
  assert.equal(incomplete.train.length, 0);
  assert.equal(incomplete.skippedMissingTurns, 1);
  const manifest = buildExportManifest({
    dbPath: "fixture.sqlite", outPath: "fixture.jsonl", trainJsonl: "", hasSystemPrompt: false, shuffled: false,
    result: incomplete,
  });
  assert.equal(manifest.skippedTierDialogues, 0);
  assert.equal(manifest.skippedIncompleteDialogues, 1);
});

test("expanded tiers preserve plain answer history and default tool history behavior", async (t) => {
  const { store } = await fixture(t, 2, true);
  const short = buildReasoningExportDataset(store, { tiers: ["short"], generalizeTools: false });
  assert.equal(short.expandTurns, true);
  assert.equal(short.format, "inline");
  assert.equal(short.train.length, 1);
  assert.ok(short.train[0].sample.tools?.length);
  assert.ok(short.train[0].sample.messages.some((message) => message.role === "tool"));
  for (const format of ["inline", "reasoning_content"] as const) {
    const medium = buildReasoningExportDataset(store, { tiers: ["medium"], format });
    assert.equal(medium.train.length, 1);
    assert.deepEqual(medium.train[0].sample.messages.slice(0, 3), [
      { role: "user", content: "问题1" },
      { role: "assistant", content: answers[0] },
      { role: "user", content: "问题2" },
    ]);
    assert.equal(medium.train[0].sample.tools, undefined);
    assert.equal(medium.skippedTierDialogues, 0);
    assert.equal(medium.skippedIncompleteDialogues, 0);
  }
});

test("complete three-turn tool dialogue preserves system prompt and seeded bytes with matching tiers", async (t) => {
  const { store } = await fixture(t, 3, true);
  for (const format of ["inline", "reasoning_content"] as const) {
    const options = { expandTurns: false, format, seed: 71, systemPrompt: "作者本人" };
    const unfiltered = buildReasoningExportDataset(store, options);
    const filtered = buildReasoningExportDataset(store, { ...options, tiers: ["short"] });
    assert.equal(unfiltered.train.length, 1);
    assert.equal(formatReasoningJsonl(filtered.train.map((record) => record.sample)),
      formatReasoningJsonl(unfiltered.train.map((record) => record.sample)));
    const sample = filtered.train[0].sample;
    assert.deepEqual(sample.messages[0], { role: "system", content: "作者本人" });
    assert.equal(sample.messages.filter((message) => message.role === "user").length, 3);
    assert.equal(sample.messages.filter((message) => message.role === "tool").length, 1);
    assert.ok(sample.tools?.length);
    const finalAnswers = sample.messages.filter((message) => message.role === "assistant" && !message.tool_calls);
    assert.equal(finalAnswers.length, 3);
    assert.deepEqual(finalAnswers.map((message) => format === "inline" ? message.content : message.reasoning_content),
      format === "inline" ? [
        `<think>\n思考1\n</think>\n\n${answers[0]}`,
        `<think>\n思考2\n</think>\n\n${answers[1]}`,
        `<think>\n思考3\n</think>\n\n${answers[2]}`,
      ] : ["思考1", "思考2", "思考3"]);
  }
});

test("CoT tool projections omit native thoughts in both formats and modes while preserving audit", async (t) => {
  const steps: ToolStep[] = [
    { ...searchStep, preCallThought: "原稿泄漏_NATIVE_SECRET_1" },
    { stepNo: 2, toolName: "todo", arguments: { action: "list" }, toolOutput: "真实回执2", preCallThought: "原文_NATIVE_SECRET_2" },
    { stepNo: 3, toolName: "todo", arguments: { action: "clear" }, toolOutput: "真实回执3", preCallThought: "  " },
  ];
  const { store, reasoningRunId } = await fixture(t, 2, true, false, steps);
  const originalAuditSteps = store.queryRunTracesWithContext(reasoningRunId)[0].toolSteps;
  for (const format of ["inline", "reasoning_content"] as const) {
    for (const expandTurns of [true, false]) {
      const result = buildReasoningExportDataset(store, { format, expandTurns, generalizeTools: false });
      assert.equal(result.omittedNativeToolThoughts, 2);
      assert.equal(result.replacementToolThoughts, 0);
      const jsonl = formatReasoningJsonl(result.train.map((record) => record.sample));
      assert.doesNotMatch(jsonl, /NATIVE_SECRET/);
      const toolMessages = result.train.flatMap((record) => record.sample.messages).filter((message) => message.tool_calls);
      assert.equal(toolMessages.length, 3);
      for (const [index, message] of toolMessages.entries()) {
        assert.equal(message.content, "");
        assert.equal(message.reasoning_content, undefined);
        assert.equal(message.tool_calls![0].function.name, steps[index].toolName);
        assert.deepEqual(JSON.parse(message.tool_calls![0].function.arguments), steps[index].arguments);
      }
      const receipts = result.train.flatMap((record) => record.sample.messages).filter((message) => message.role === "tool");
      assert.deepEqual(receipts.map((message) => message.content), steps.map((step) => step.toolOutput));
      assert.match(jsonl, /思考1/);
      assert.match(jsonl, /思考2/);
      const manifest = buildExportManifest({
        dbPath: "fixture.sqlite", outPath: "fixture.jsonl", trainJsonl: jsonl,
        hasSystemPrompt: false, shuffled: false, result,
      });
      assert.equal(manifest.toolThoughtPolicy, "omit");
      assert.equal(manifest.omittedNativeToolThoughts, 2);
      assert.equal(manifest.replacementToolThoughts, 0);
      assert.equal(manifest.trainingProjectionVersion, REASONING_TRAINING_PROJECTION_VERSION);
    }
  }
  const excluded = buildReasoningExportDataset(store, { expandTurns: false, tiers: ["short"] });
  assert.equal(excluded.omittedNativeToolThoughts, 0, "excluded dialogues do not contribute projection counts");
  const traces = store.queryRunTracesWithContext(reasoningRunId);
  assert.deepEqual(traces[0].toolSteps, originalAuditSteps);
  const audit = formatReviewMarkdown(store.getReasoningRun(reasoningRunId)!, traces);
  assert.match(audit, /原稿泄漏_NATIVE_SECRET_1/);
  assert.match(audit, /原文_NATIVE_SECRET_2/);
});

test("complete dialogue dedup selects one source run and never repairs it with older turns", async (t) => {
  const { store, sourceRunId, latestSourceRunId } = await fixture(t, 3, false, true);
  const latest = buildReasoningExportDataset(store, { expandTurns: false, dedup: "latest" });
  assert.deepEqual(latest.includedSourceRunIds, [latestSourceRunId]);
  assert.equal(latest.train[0].sample.messages[1].content, `<think>\n思考1\n</think>\n\n新版${answers[0]}`);
  const latestTurns = store.queryCandidateTurns({ dedup: "latest" });
  storeConnection(store).prepare("UPDATE reasoning_traces SET decision = 'drop' WHERE attempt_id = ?").run(latestTurns[1].attemptId);
  const incompleteLatest = buildReasoningExportDataset(store, { expandTurns: false, dedup: "latest" });
  assert.equal(incompleteLatest.train.length, 0);
  assert.equal(incompleteLatest.skippedIncompleteDialogues, 1);
  const earliest = buildReasoningExportDataset(store, { expandTurns: false, dedup: "earliest" });
  assert.equal(earliest.train.length, 1);
  assert.deepEqual(earliest.includedSourceRunIds, [sourceRunId]);
});
