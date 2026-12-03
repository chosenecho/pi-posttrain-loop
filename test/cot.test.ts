import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadCotAssets } from "../src/cot/assets.js";
import { runCotBackfill } from "../src/cot/backfill.js";
import { DEFAULT_COT_CHECK_CONFIG } from "../src/cot/checks.js";
import { buildCotExportDataset, formatCotJsonl, formatReviewMarkdown } from "../src/cot/export.js";
import { CotStore } from "../src/cot/store.js";
import type { PiClient, PiRequest } from "../src/engine/index.js";
import { DataMakerStore } from "../src/sft/store/index.js";
import { storeConnection } from "./fixtures/store-connection.js";

async function tempDir(t: TestContext): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "data-maker-cot-test-")));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function runCli(script: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", script, ...args], {
      cwd: join(import.meta.dirname, ".."),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function seedUnifiedDb(dbPath: string): {
  runId: number;
  resultIds: number[];
  attemptIds: number[];
  secretMaterialText: string;
} {
  const store = new DataMakerStore(dbPath);
  const secretMaterialText = "机密原始视频转写稿_UNIQUE_MATERIAL_MARKER_9981：同学们欢迎来到本期视频，这里有很多录播口癖。";
  try {
    const matA = store.upsertMaterial({
      videoId: "BV1VIDEOA/P001",
      content: secretMaterialText,
      sourcePath: "data/BV1VIDEOA.md",
    });
    const matB = store.upsertMaterial({
      videoId: "BV1VIDEOB/P001",
      content: "另一份原始材料内容_MATERIAL_B_7721",
      sourcePath: "data/BV1VIDEOB.md",
    });

    const qRunId = store.createRun({
      kind: "question_generation",
      maxAttempts: 1,
      maxTurns: 1,
      config: { mode: "live" },
      prompts: { question: "q" },
      skills: [],
      exportPolicy: { training_enabled: false },
    });
    store.finishRun(qRunId, "completed");

    const q1 = store.insertQuestion({
      materialId: matA.id,
      question: "为什么很多人越强调自我感动，越难真正改变处境？",
      generationRunId: qRunId,
    }).record.id;
    const q2 = store.insertQuestion({
      materialId: matB.id,
      question: "制度约束和个体自律到底谁更根本？",
      generationRunId: qRunId,
    }).record.id;

    const runId = store.createRun({
      kind: "answer_judge",
      maxAttempts: 3,
      maxTurns: 2,
      config: { mode: "live" },
      prompts: { answer: "a", judge: "j" },
      skills: [],
      exportPolicy: { training_enabled: true },
    });

    const itemMap = store.createRunItems(runId, [q1, q2]);
    const attemptIds: number[] = [];
    const resultIds: number[] = [];

    // Dialogue 1 (2 turns, matA)
    const item1 = itemMap.get(q1)!;
    store.startRunItem(item1);
    const t1 = store.createTurn({ runItemId: item1, turnNo: 1 });
    const a1 = store.startAttempt({ turnId: t1, attemptNo: 1 });
    const ans1 =
      "因为自我感动本质上是在用情绪消费替代现实改造。一个人觉得自己很委屈、很努力的时候，大脑立刻就领到了一笔廉价的道德奖赏，好像光凭态度就已经尽了责任。结果真正的结构性障碍、利益分配和行动代价一点都没碰，反而把受苦本身当成了某种免责证明。时间一长，人不是没力气走出去，而是已经习惯在那种悲情叙事里确认自身价值了。想打破这个循环，第一步恰恰是戒掉这种自我安抚，把情绪和现实处境剥离开来看。";
    const c1a = store.startModelCall({ runId, role: "answer", turnId: t1, attemptId: a1, inputRefs: { material: matA.id, question: q1 } });
    store.finishModelCall(c1a, ans1);
    store.recordAttemptAnswer(a1, ans1);
    const c1j = store.startModelCall({ runId, role: "judge", turnId: t1, attemptId: a1, inputRefs: { question: q1, answer: a1 } });
    store.commitJudgeOutcome({
      runItemId: item1,
      turnId: t1,
      turnNo: 1,
      attemptId: a1,
      judgeCallId: c1j,
      judgeOutputText: JSON.stringify({ decision: "pass", issues: [], feedback: "" }),
      review: { decision: "pass", issues: [], feedback: "" },
      isFinalTurn: false,
      exhaustedBudget: false,
    });
    attemptIds.push(a1);

    const t2 = store.createTurn({
      runItemId: item1,
      turnNo: 2,
      userContent: "那如果现实条件短期真改不了，靠自我安慰撑过去难道不对吗？",
    });
    const a2 = store.startAttempt({ turnId: t2, attemptNo: 1 });
    const ans2 =
      "撑过去和自我感动是两回事。人在逆境里找心理缓冲很正常，只要你心里清楚那只是临时止痛药，不是治病方案。问题出在很多人吃止痛药吃出了崇高感，开始反过来美化病灶本身，甚至谁提醒他看病就跟谁急。保留清醒的缓冲没问题，把缓冲当成终极意义才会真正锁死出路。";
    const c2a = store.startModelCall({ runId, role: "answer", turnId: t2, attemptId: a2, inputRefs: { material: matA.id, question: q1 } });
    store.finishModelCall(c2a, ans2);
    store.recordAttemptAnswer(a2, ans2);
    const c2j = store.startModelCall({ runId, role: "judge", turnId: t2, attemptId: a2, inputRefs: { question: q1, answer: a2 } });
    const commit1 = store.commitJudgeOutcome({
      runItemId: item1,
      turnId: t2,
      turnNo: 2,
      attemptId: a2,
      judgeCallId: c2j,
      judgeOutputText: JSON.stringify({ decision: "pass", issues: [], feedback: "" }),
      review: { decision: "pass", issues: [], feedback: "" },
      isFinalTurn: true,
      exhaustedBudget: false,
    });
    attemptIds.push(a2);
    resultIds.push(commit1.resultId!);

    // Dialogue 2 (1 turn, matB)
    const item2 = itemMap.get(q2)!;
    store.startRunItem(item2);
    const t3 = store.createTurn({ runItemId: item2, turnNo: 1 });
    const a3 = store.startAttempt({ turnId: t3, attemptNo: 1 });
    const ans3 =
      "把这两者拆成谁更根本，本身就掉进了伪命题。制度划定的是底线、激励和博弈边界，没有稳固的制度约束，再好的个体自律也会在劣币驱逐良币里迅速耗尽；但制度条文永远写不尽所有灰区，离开具体人的判断与底线，任何规则都会被钻空子玩坏。真正有效的秩序，是用制度把守规矩的成本降下来，再让个体自律有地方落脚。";
    const c3a = store.startModelCall({ runId, role: "answer", turnId: t3, attemptId: a3, inputRefs: { material: matB.id, question: q2 } });
    store.finishModelCall(c3a, ans3);
    store.recordAttemptAnswer(a3, ans3);
    const c3j = store.startModelCall({ runId, role: "judge", turnId: t3, attemptId: a3, inputRefs: { question: q2, answer: a3 } });
    const commit2 = store.commitJudgeOutcome({
      runItemId: item2,
      turnId: t3,
      turnNo: 1,
      attemptId: a3,
      judgeCallId: c3j,
      judgeOutputText: JSON.stringify({ decision: "pass", issues: [], feedback: "" }),
      review: { decision: "pass", issues: [], feedback: "" },
      isFinalTurn: true,
      exhaustedBudget: false,
    });
    attemptIds.push(a3);
    resultIds.push(commit2.resultId!);

    store.finishRun(runId, "completed");
    return { runId, resultIds, attemptIds, secretMaterialText };
  } finally {
    store.close();
  }
}

test("end-to-end CoT backfill enforces material isolation, decoupled skill input, rule/LLM rewrites, drops, turn-expanded ms-swift export, and review markdown", async (t) => {
  const dir = await tempDir(t);
  const dbPath = join(dir, "unified.sqlite");
  const { secretMaterialText } = seedUnifiedDb(dbPath);

  const assets = await loadCotAssets();

  const store = new CotStore(dbPath);
  try {
    const candidates = store.queryCandidateTurns({ allFormal: true });
    assert.equal(candidates.length, 3);
    assert.equal(candidates[0].history.length, 0);
    assert.equal(candidates[1].history.length, 2); // Turn 2 carries Turn 1 user+assistant pure history

    const writerCalls: PiRequest[] = [];
    const judgeCalls: PiRequest[] = [];
    const writerCallCounts = new Map<string, number>();

    const client: PiClient = {
      async execute(req) {
        if (req.roleId === "cot.writer") {
          writerCalls.push(req);
          const serialized = JSON.stringify(req.input) + req.systemPrompt;
          assert.equal(serialized.includes(secretMaterialText), false, "raw material leaked to writer");
          assert.equal(req.systemPrompt.includes("<cot-writer>"), false, "writer systemPrompt must not inject skill XML");
          assert.equal(req.input.skill, assets.skills.writer.body, "writer skill must arrive via input.skill");
          assert.equal("targetThinkTier" in req.input, false);
          assert.equal("targetChars" in req.input, false);

          const q = String(req.input.question);
          const count = (writerCallCounts.get(q) ?? 0) + 1;
          writerCallCounts.set(q, count);

          if (q.includes("自我感动")) {
            if (count === 1) {
              return { text: "原稿和材料中提到自我感动很不好，按要求控制字数，所以我打算直接反驳一下。", toolSteps: [], toolAttempts: [], durationMs: 0 };
            }
            assert.ok(typeof req.input.feedback === "string" && req.input.feedback.length > 0);
            return { text: "他抓住了情绪消费这个现象，得先点破这种悲情叙事其实是在提前兑现道德免责。沿着这个口子拆开，先说为什么廉价奖赏会让人停在原地，再点出把受苦当勋章的隐患，最后把情绪和现实处境切开给个落点。", toolSteps: [], toolAttempts: [], durationMs: 0 };
          }

          if (q.includes("自我安慰")) {
            if (count === 1) {
              return { text: "他拿现实改不了来反问，我得先肯定缓冲本身合理，再切开临时止痛和美化困境的边界，语气收干脆些，别把前轮讲过的重复一遍。", toolSteps: [], toolAttempts: [], durationMs: 0 };
            }
            assert.ok(String(req.input.feedback).includes("聚焦"));
            return { text: "这轮追问拿现实难改来卡边界，正好把临时止痛和沉溺悲情彻底劈开。先承认逆境里找缓冲很正常，但马上卡死底线：别把止痛药捧成崇高意义，直接回击美化病灶那一层就够了。", toolSteps: [], toolAttempts: [], durationMs: 0 };
          }

          return { text: "把制度和自律做成二选一，本身就是把一对相互依存的齿轮硬拆开了。先戳破这个伪对立，再分别点出缺制度会耗干好人、缺自律会玩坏条文，最后归到降低守规成本上。", toolSteps: [], toolAttempts: [], durationMs: 0 };
        }

        judgeCalls.push(req);
        assert.equal(JSON.stringify(req.input).includes(secretMaterialText), false, "raw material leaked to judge");
        assert.equal(req.systemPrompt.includes("<cot-judge>"), false, "judge systemPrompt must not inject skill XML");
        assert.equal(req.input.skill, assets.skills.judge?.body, "judge skill must arrive via input.skill");
        assert.equal("targetThinkTier" in req.input, false);
        const metrics = req.input.referenceMetrics as Record<string, unknown> | undefined;
        assert.ok(metrics && typeof metrics.charCount === "number" && !("targetChars" in metrics));
        const q = String(req.input.question);
        const reasoning = String(req.input.reasoning);
        if (q.includes("自我安慰") && reasoning.includes("别把前轮讲过的重复一遍")) {
          return {
            text: JSON.stringify({
              decision: "revise",
              issues: ["收尾略带元指令口吻"],
              feedback: "去掉提醒自己别重复的元指令口吻，聚焦在止痛与沉溺的边界区分上。",
            }),
            toolSteps: [],
            toolAttempts: [],
            durationMs: 0,
          };
        }
        if (q.includes("制度约束")) {
          return {
            text: JSON.stringify({
              decision: "drop",
              issues: ["测试丢弃分支"],
              feedback: "测试主动丢弃该样本。",
            }),
            toolSteps: [],
            toolAttempts: [],
            durationMs: 0,
          };
        }
        return { text: JSON.stringify({ decision: "pass", issues: [], feedback: "" }), toolSteps: [], toolAttempts: [], durationMs: 0 };
      },
    };

    const backfill = await runCotBackfill({
      store,
      candidates,
      writerPrompt: assets.prompts.writer,
      writerSkill: assets.skills.writer,
      judgePrompt: assets.prompts.judge,
      judgeSkill: assets.skills.judge,
      writerModel: "mock-qwen3.8-27b",
      judgeModel: "mock-judge",
      concurrency: 2,
      maxRewrites: 2,
      checkConfig: DEFAULT_COT_CHECK_CONFIG,
      client,
    });

    assert.equal(backfill.selectedTurns, 3);
    assert.equal(backfill.stats.passed, 2);
    assert.equal(backfill.stats.dropped, 1);
    assert.equal(backfill.stats.errored, 0);
    // Rule failure on Dialogue 1 Turn 1 attempt 1 must NOT invoke LLM judge unnecessarily:
    // Judge called once for D1T1(attempt 2), twice for D1T2(attempt 1+2), once for D2T1(attempt 1) = 4
    assert.equal(judgeCalls.length, 4);

    // Verify --only-missing now skips the 2 already-passed turns and only returns the 1 dropped turn
    const missing = store.queryCandidateTurns({ allFormal: true, onlyMissing: true });
    assert.equal(missing.length, 1);
    assert.ok(missing[0].question.includes("制度约束"));

    // Verify default ms-swift 4.6.0 export uses inline <think>\n...\n</think>\n\n format with expandTurns=true
    const exportedInline = buildCotExportDataset(store, {
      cotRunId: backfill.cotRunId,
      allFormal: true,
      expandTurns: true,
    });
    assert.equal(exportedInline.format, "inline");
    assert.equal(exportedInline.train.length, 2);
    const inlineS2 = exportedInline.train[1].sample.messages;
    assert.equal(inlineS2[1].content.includes("<think>"), false, "history turn stays clean in inline format");
    assert.match(inlineS2[3].content, /^<think>\n[\s\S]+\n<\/think>\n\n/);
    assert.equal("reasoning_content" in inlineS2[3], false);

    // Verify explicit format="reasoning_content" (for direct HF apply_chat_template)
    const exportedRc = buildCotExportDataset(store, {
      cotRunId: backfill.cotRunId,
      allFormal: true,
      expandTurns: true,
      format: "reasoning_content",
      systemPrompt: "你是作者本人。",
    });
    assert.equal(exportedRc.train.length, 2);
    assert.equal(exportedRc.skippedMissingTurns, 1);

    // Sample 1: system + user1 + assistant1(reasoning_content + content)
    const s1 = exportedRc.train[0].sample.messages;
    assert.equal(s1.length, 3);
    assert.equal(s1[0].role, "system");
    assert.equal(s1[2].role, "assistant");
    assert.ok(typeof s1[2].reasoning_content === "string" && s1[2].reasoning_content.length > 40);
    assert.ok(!s1[2].content.includes("<think>"));

    // Sample 2: system + user1 + assistant1(PURE content, NO reasoning_content) + user2 + assistant2(reasoning_content)
    const s2 = exportedRc.train[1].sample.messages;
    assert.equal(s2.length, 5);
    assert.equal(s2[2].role, "assistant");
    assert.equal("reasoning_content" in s2[2], false, "history assistant turn must NOT carry reasoning_content");
    assert.equal(s2[2].content.includes("<think>"), false, "history assistant turn must NOT contain <think>");
    assert.equal(s2[4].role, "assistant");
    assert.ok(typeof s2[4].reasoning_content === "string" && s2[4].reasoning_content.length > 40);

    // Verify strict single-line JSONL output
    const jsonlInline = formatCotJsonl(exportedInline.train.map((r) => r.sample));
    const jsonlLines = jsonlInline.trimEnd().split("\n");
    assert.equal(jsonlLines.length, 2);
    for (const line of jsonlLines) {
      assert.doesNotThrow(() => JSON.parse(line));
    }

    // Verify Markdown review sheet contains stats, passed items, and dropped diagnostics
    const runRecord = store.getCotRun(backfill.cotRunId)!;
    const traces = store.queryRunTracesWithContext(backfill.cotRunId);
    const md = formatReviewMarkdown(runRecord, traces, backfill.stats);
    assert.match(md, /CoT 脱稿补写审阅稿/);
    assert.match(md, /已通过样本（2 条）/);
    assert.match(md, /未通过 \/ 异常样本（1 条）/);
    assert.match(md, /测试丢弃分支/);

    // Verify startup recovery marks orphaned running runs/traces as interrupted without touching passed traces
    const orphanRun = store.createCotRun({
      writerModel: "m",
      judgeModel: null,
      config: {},
      prompts: {},
      skills: [],
    });
    store.startTrace({
      cotRunId: orphanRun,
      attemptId: candidates[2].attemptId,
      resultId: candidates[2].resultId,
      turnNo: 1,
      lengthTier: "short",
    });
    storeConnection(store).prepare("UPDATE cot_runs SET owner_token = NULL WHERE id = ?").run(orphanRun);
    const recovered = store.recoverInterruptedRuns();
    assert.deepEqual(recovered, { runs: 1, traces: 1 });
    assert.equal(store.getPassedCotMap(backfill.cotRunId).size, 2);
  } finally {
    store.close();
  }
});

test("cot CLI --help, status, and export work offline without API keys", async (t) => {
  const dir = await tempDir(t);
  const dbPath = join(dir, "cli-test.sqlite");
  seedUnifiedDb(dbPath);

  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.LLM_API_KEY;
  delete cleanEnv.LLM_BASE_URL;
  delete cleanEnv.LLM_MODEL;
  delete cleanEnv.COT_API_KEY;
  delete cleanEnv.COT_BASE_URL;
  delete cleanEnv.COT_MODEL;

  const helpRes = await runCli("src/cli/index.ts", ["cot", "--help"], cleanEnv);
  assert.equal(helpRes.code, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /CoT 脱稿思考链制作/);

  // status works read-only even before cot_runs table exists in the DB
  const statusRes = await runCli("src/cli/index.ts", ["cot", "weimingzi", "status", "--db", dbPath], cleanEnv);
  assert.equal(statusRes.code, 0, statusRes.stderr);
  const statusJson = JSON.parse(statusRes.stdout) as {
    candidateResults: number;
    candidateTurns: number;
    missingTurns: number;
    cotRuns: unknown[];
  };
  assert.equal(statusJson.candidateResults, 2);
  assert.equal(statusJson.candidateTurns, 3);
  assert.equal(statusJson.missingTurns, 3);
  assert.deepEqual(statusJson.cotRuns, []);

  // Seed one passed trace for both videos to test export + --val-ratio + --review-md offline
  const store = new CotStore(dbPath);
  try {
    const cands = store.queryCandidateTurns({ allFormal: true });
    const runId = store.createCotRun({
      writerModel: "test-writer",
      judgeModel: null,
      config: {},
      prompts: {},
      skills: [],
    });
    for (const c of cands) {
      const tid = store.startTrace({
        cotRunId: runId,
        attemptId: c.attemptId,
        resultId: c.resultId,
        turnNo: c.turnNo,
        lengthTier: c.lengthTier,
      });
      store.completeTrace(tid, {
        status: "completed",
        decision: "pass",
        rewriteCount: 0,
        reasoning: `围绕这个问题先拆核心前提，再明确我的判断落点与推进顺序（样本${c.attemptId}，保持简洁自然直觉）。`,
        checks: { finalMetrics: null, llmReview: null, attempts: [] },
        rawOutput: "ok",
      });
    }
    store.finishCotRun(runId, "completed");
  } finally {
    store.close();
  }

  const outJsonl = join(dir, "train-cot.jsonl");
  const valJsonl = join(dir, "val-cot.jsonl");
  const manifestPath = join(dir, "manifest.json");
  const reviewPath = join(dir, "review.md");

  const expRes = await runCli(
    "src/cli/index.ts",
    [
      "cot", "weimingzi", "export",
      "--db", dbPath,
      "--cot-run", "1",
      "--out", outJsonl,
      "--val-out", valJsonl,
      "--val-ratio", "0.5",
      "--shuffle",
      "--seed", "42",
      "--manifest", manifestPath,
      "--review-md", reviewPath,
    ],
    cleanEnv,
  );
  assert.equal(expRes.code, 0, expRes.stderr);

  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    trainSamples: number;
    valSamples: number;
    trainVideoCount: number;
    valVideoCount: number;
    format: string;
    expandTurns: boolean;
    recommendedMsSwiftArgs: string[];
  };
  assert.equal(manifest.trainSamples + manifest.valSamples, 3);
  assert.equal(manifest.trainVideoCount, 1);
  assert.equal(manifest.valVideoCount, 1);
  assert.equal(manifest.format, "inline");
  assert.equal(manifest.expandTurns, true);
  assert.deepEqual(manifest.recommendedMsSwiftArgs, [
    "--model_type", "qwen3_5",
    "--template", "qwen3_8",
    "--use_chat_template", "true",
    "--enable_thinking", "true",
    "--loss_scale", "last_round",
  ]);

  const reviewContent = await readFile(reviewPath, "utf8");
  assert.match(reviewContent, /已通过样本（3 条）/);
});
