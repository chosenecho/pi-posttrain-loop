import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseDpoPairwiseDecision } from "../src/dpo/roles.js";
import type { PiClient } from "../src/engine/index.js";
import {
  DpoStore,
  getDpoStatus,
  evaluateDpoSampleRules,
  loadDpoJudgeAssets,
  runDpoExportWorkflow,
  runDpoJudgeWorkflow,
  runDpoReviewWorkflow,
  runDpoSampleWorkflow,
  splitThinkAndAnswer,
  type DpoSampler,
} from "../src/dpo/index.js";

const questionClient: PiClient = {
  async execute({ roleId }) {
    assert.equal(roleId, "dpo.question-check");
    return { text: '{"decision":"pass","reason":"测试问题完整"}', durationMs: 1, toolSteps: [], toolAttempts: [] };
  },
};

test("splitThinkAndAnswer handles inline <think>, separate reasoning, and malformed tags", () => {
  const inline = splitThinkAndAnswer("<think>\n先抓主要矛盾。\n</think>\n\n这事不能各打五十大板。");
  assert.equal(inline.thinkTagMalformed, false);
  assert.equal(inline.thinking, "先抓主要矛盾。");
  assert.equal(inline.answer, "这事不能各打五十大板。");
  assert.equal(inline.inlineText, "<think>\n先抓主要矛盾。\n</think>\n\n这事不能各打五十大板。");

  const separate = splitThinkAndAnswer("直接切中要害。", "先确认核心前提。");
  assert.equal(separate.thinkTagMalformed, false);
  assert.equal(separate.thinking, "先确认核心前提。");
  assert.equal(separate.answer, "直接切中要害。");
  assert.equal(separate.inlineText, "<think>\n先确认核心前提。\n</think>\n\n直接切中要害。");

  const broken = splitThinkAndAnswer("<think>\n没闭合的思考过程");
  assert.equal(broken.thinkTagMalformed, true);
});

test("evaluateDpoSampleRules enforces think safety and anti-AI/anti-hedging rules", () => {
  const clean = evaluateDpoSampleRules({
    rawContent:
      "<think>\n核心是拆掉假二选一。\n</think>\n\n你先把这个假二选一拆掉。现实里的矛盾根本不是躺平或者内卷二选一，而是你在现有位置上能不能看清自己手里有什么筹码，先把能落地的第一步干出来，别被情绪牵着走。",
    sourceProfile: "short",
  });
  assert.equal(clean.rules.broken, false);
  assert.equal(clean.rules.thinkRunaway, false);
  assert.equal(clean.rules.eligibleChosenByRules, true);

  const aiCliche = evaluateDpoSampleRules({
    rawContent:
      "<think>\n思考。\n</think>\n\n综上所述，我们需要辩证地看待这个问题。\n- 第一点：各有道理\n- 第二点：因人而异",
    sourceProfile: "medium",
  });
  assert.equal(aiCliche.rules.broken, false);
  assert.ok(aiCliche.rules.markdownHits.length > 0);
  assert.ok(aiCliche.rules.aiClicheHits.length > 0);
  assert.equal(aiCliche.rules.eligibleChosenByRules, false);

  const runawayThink = evaluateDpoSampleRules({
    rawContent: `<think>\n${"反复碎碎念同样的废话循环测试字符串".repeat(80)}\n</think>\n\n正文虽然还可以，但思考死循环了。`,
    sourceProfile: "short",
    config: { maxThinkChars: 200 },
  });
  assert.equal(runawayThink.rules.thinkRunaway, true);
  assert.equal(runawayThink.rules.eligibleChosenByRules, false);
});

test("DPO end-to-end workflow: outcome-only judging preserves full <think> + answer in export", async t => {
  const workDir = mkdtempSync(join(tmpdir(), "pi-dpo-test-"));
  const dbPath = join(workDir, "weimingzi-dpo.sqlite");
  try {
    const store = new DpoStore(dbPath);
    try {
      store.insertPrompts([
        {
          sourceAttemptId: 101,
          sourceResultId: 11,
          sourceRunId: 1,
          sourceProfile: "medium",
          videoId: "BV1TEST000001/P001",
          videoKey: "BV1TEST000001",
          turnNo: 2,
          turnCount: 2,
          history: [
            { role: "user", content: "为什么大家总爱在争论里和稀泥？" },
            { role: "assistant", content: "因为和稀泥最省力，不用承担判断的责任。" },
          ],
          question: "可万一两边确实都有一点道理呢？",
          materialExcerpt: "辩证法不是各打五十大板，而是抓住主导矛盾。",
          goldAnswer: "各打五十大板不是辩证法，而是回避主导矛盾。",
        },
        {
          sourceAttemptId: 102,
          sourceResultId: 12,
          sourceRunId: 1,
          sourceProfile: "trap",
          videoId: "BV1TEST000002/P001",
          videoKey: "BV1TEST000002",
          turnNo: 1,
          turnCount: 1,
          history: [],
          question: "所以你觉得努力完全没用，干脆躺平就行了？",
          materialExcerpt: "反对假二选一。",
          goldAnswer: "先拆掉你这个假二选一。",
        },
      ]);
    } finally {
      store.close();
    }

    const beforeStatus = readFileSync(dbPath);
    assert.equal(getDpoStatus({dbPath}).summary?.totalPrompts,2);
    assert.deepEqual(readFileSync(dbPath),beforeStatus);
    const callsByPrompt = new Map<string, number>();
    const fakeSampler: DpoSampler = async ({ messages }) => {
      const lastUser = messages[messages.length - 1]!.content;
      const idx = callsByPrompt.get(lastUser) ?? 0;
      callsByPrompt.set(lastUser, idx + 1);

      if (lastUser.includes("都有一点道理")) {
        if (idx === 0) {
          return {
            rawContent:
              "<think>\n先区分主次矛盾，不要滑坡成各打五十大板。\n</think>\n\n两边都有局部事实，不代表两边在主要矛盾上是对等的。你拿局部合理性去抹平核心冲突，本质上就是不想做判断。真正有用的分析是先分清哪一边决定了局面的走向，再谈次要因素的边界，而不是一句各有道理就把问题糊弄过去。",
            separateReasoning: null,
          };
        }
        return {
          rawContent:
            "<think>\n从正反两方面来分析。\n</think>\n\n综上所述，这个问题需要辩证地看待，一方面甲方的观点有其合理性，另一方面乙方的诉求也能理解，各有道理，因人而异。",
          separateReasoning: null,
        };
      }

      // Prompt 2: both samples will produce inconsistent pairwise verdict -> rejected.
      if (idx === 0) {
        return {
          rawContent:
            "<think>\n拆掉假二选一。\n</think>\n\n你先把努力没用还是直接躺平这个假二选一拆掉。否定盲目内卷不等于否定行动本身，关键是找准能积累真实能力的方向，而不是在无意义的消耗里打转。",
          separateReasoning: null,
        };
      }
      return {
        rawContent:
          "<think>\n也拆掉假二选一。\n</think>\n\n别顺着非黑即白的框走。看清结构约束不是让你躺平摆烂，而是让你把有限精力花在真正有回报的硬技能和现实连接上。",
        separateReasoning: null,
      };
    };

    const sampleRes = await runDpoSampleWorkflow({
      questionClient,
      dbPath,
      modelId: "qwen3-sft-test",
      samplesPerPrompt: 2,
      sampler: fakeSampler,
      concurrency: 1,
    });
    assert.equal(sampleRes.okSamples, 4);
    assert.equal(sampleRes.brokenSamples, 0);

    // Mock judge: verify `<think>` is NEVER sent to judge prompts.
    const fakeJudgeClient: PiClient = {
      async execute(request) {
        const serialized = JSON.stringify(request.input);
        assert.equal(
          serialized.includes("<think>"),
          false,
          "DPO judge must receive stripped final answers only, never <think>",
        );
        const payload = request.input;
        if ("candidateAnswer" in payload) {
          const ans = String(payload.candidateAnswer);
          const isHedging = ans.includes("综上所述") && ans.includes("因人而异");
          return {
            text: JSON.stringify({
              hedging: isHedging,
              aiTone: isHedging ? 2 : 0,
              stanceOk: true,
              hallucinated: false,
              score: isHedging ? 38 : 88,
              reason: isHedging ? "明显端水且AI套话严重" : "直给且抓主矛盾",
            }),
            toolSteps: [],
            toolAttempts: [],
            durationMs: 1,
          };
        }

        // Pairwise
        const a = String(payload.answerA);
        const b = String(payload.answerB);
        if (a.includes("综上所述") && !b.includes("综上所述")) {
          return {
            text: JSON.stringify({ winner: "B", margin: "clear_win", reason: "B不端水且自然口语" }),
            toolSteps: [],
            toolAttempts: [],
            durationMs: 1,
          };
        }
        if (b.includes("综上所述") && !a.includes("综上所述")) {
          return {
            text: JSON.stringify({ winner: "A", margin: "clear_win", reason: "A不端水且自然口语" }),
            toolSteps: [],
            toolAttempts: [],
            durationMs: 1,
          };
        }
        // Inconsistent / tie for prompt 2
        return {
          text: JSON.stringify({ winner: "A", margin: "slight_win", reason: "两者差距不大" }),
          toolSteps: [],
          toolAttempts: [],
          durationMs: 1,
        };
      },
    };

    const assets = await loadDpoJudgeAssets();
    const judgeRes = await runDpoJudgeWorkflow({
      dbPath,
      sampleRunId: sampleRes.sampleRunId,
      minScoreGap: 0,
      judgeClient: fakeJudgeClient,
      judgeModel: "mock-judge",
      assets,
      concurrency: 1,
    });
    assert.equal(judgeRes.acceptedPairs, 1);
    assert.equal(judgeRes.rejectedPairs, 1);

    let replays = 0;
    const resumeOptions = {
      dbPath,judgeRunId:judgeRes.judgeRunId,judgeModel:"mock-judge",assets,concurrency:1,minScoreGap:0,
      judgeClient: {execute: async (request: Parameters<PiClient["execute"]>[0]) => {
        replays++;
        return fakeJudgeClient.execute(request);
      }},
    };
    for (const changed of [{judgeModel:"other"}, {minChosenScore:10}, {sampleRunId:9999}, {limit:1}]) {
      await assert.rejects(runDpoJudgeWorkflow({...resumeOptions, ...changed, reusePairs:true}), /screening_mismatch/);
    }
    await assert.rejects(runDpoJudgeWorkflow({ ...resumeOptions, minChosenScore: 90 }), /screening_mismatch/);
    const interrupted = new DpoStore(dbPath);
    try {
      interrupted.finishJudgeRun(judgeRes.judgeRunId, "interrupted", "stopped");
    } finally {
      interrupted.close();
    }
    const snapshot = (id = judgeRes.judgeRunId) => {
      const db = new DpoStore(dbPath, { readOnly: true });
      try {
        return {
          run: db.getJudgeRun(id)!,
          screens: db.listScreeningsForRun(id),
          pairs: db.completedPairs(id),
          accepted: db.listAcceptedPairBundles(id).map(bundle => bundle.pair),
        };
      } finally {
        db.close();
      }
    };
    const original = snapshot();
    const changedRules = await loadDpoJudgeAssets({
      pairwiseSkillPath: [assets.skills.pairwise.path, assets.skills.screen.path].join(","),
    });
    await t.test("judge rejects changed rules before resuming or replacing any verdict", async () => {
      for (const changed of [
        changedRules,
        { ...assets, skills: { ...assets.skills, pairwise: { ...assets.skills.pairwise, body: "新版比较" } } },
        { ...assets, prompts: { ...assets.prompts, pairwise: "新版比较提示" } },
        { ...assets, skills: { ...assets.skills, screen: { ...assets.skills.screen, body: "新版初筛" } } },
        { ...assets, prompts: { ...assets.prompts, screen: "新版初筛提示" } },
      ]) {
        for (const reusePairs of [false, true]) {
          await assert.rejects(runDpoJudgeWorkflow({ ...resumeOptions, assets: changed, reusePairs }),
            new RegExp(`--sample-run ${sampleRes.sampleRunId}.*新建`));
          assert.deepEqual(snapshot(), original);
          assert.equal(replays, 0);
        }
      }
    });
    await t.test("new judge run on the same samples screens independently and swaps answers", async () => {
      const orders: string[][] = [];
      const rebuilt = await runDpoJudgeWorkflow({
        ...resumeOptions, judgeRunId: undefined, sampleRunId: sampleRes.sampleRunId, assets: changedRules,
        judgeClient: { async execute(request) {
          if ("answerA" in request.input) {
            assert.equal(request.input.skill, changedRules.skills.pairwise.body);
            orders.push([String(request.input.answerA), String(request.input.answerB)]);
          }
          return fakeJudgeClient.execute(request);
        } },
      });
      assert.notEqual(rebuilt.judgeRunId, judgeRes.judgeRunId);
      assert.equal(rebuilt.screenedSamples, 4);
      assert.equal(orders.length, 4);
      for (const i of [0, 2]) assert.deepEqual(orders[i + 1], [...orders[i]!].reverse());
      assert.equal(JSON.parse(snapshot(rebuilt.judgeRunId).run.skillsJson)[1].sha256, changedRules.skills.pairwise.sha256);
      assert.deepEqual(snapshot(), original);
    });
    const resumed = await runDpoJudgeWorkflow({...resumeOptions,reusePairs:true});
    await t.test("judge resume clears interruption", () => {
      const recovered = new DpoStore(dbPath, { readOnly: true });
      try {
        const run = recovered.getJudgeRun(judgeRes.judgeRunId)!;
        assert.equal(run.status, "completed");
        assert.equal(run.error, null);
        assert.ok(run.finishedAt);
      } finally {
        recovered.close();
      }
    });
    assert.equal(replays,0);
    assert.equal(resumed.acceptedPairs,1);
    assert.equal(resumed.rejectedPairs,1);
    await runDpoJudgeWorkflow({...resumeOptions,reusePairs:true,allowSlightWin:true});
    assert.equal(replays,4,"changed policy must run both directions");
    assert.equal(JSON.parse(snapshot().run.configJson).allowSlightWin, true);
    assert.equal(JSON.parse(snapshot().accepted[0]!.rawJson).policy.allowSlightWin, true);
    await t.test("a failed policy change blocks stale pairs from both review and export", async () => {
      for (const change of [{ allowSlightWin: false }, { allowSlightWin: false, minScoreGap: 1 }]) {
        await assert.rejects(runDpoJudgeWorkflow({
          ...resumeOptions, ...change, reusePairs: true, callMaxAttempts: 1,
          judgeClient: { async execute() { throw Error("comparison interrupted"); } },
        }), /comparison interrupted/);
        for (const workflow of [runDpoReviewWorkflow, runDpoExportWorkflow]) {
          await assert.rejects(workflow({
            dbPath, judgeRunId: judgeRes.judgeRunId, outPath: join(workDir, "stale.jsonl"),
          }), /pair_policy_mismatch/);
        }
        const recovered = await runDpoJudgeWorkflow({
          ...resumeOptions, ...change, reusePairs: true, judgeClient: fakeJudgeClient,
        });
        assert.equal(recovered.acceptedPairs, 1);
        assert.equal(snapshot().accepted.length, 1);
      }
    });
    await runDpoJudgeWorkflow(resumeOptions);
    assert.equal(replays,8,"default must preserve explicit re-judging");
    assert.equal(JSON.parse(snapshot().run.configJson).allowSlightWin, false);

    await t.test("legacy runs require complete rule snapshots before resuming", async () => {
      const db = new DpoStore(dbPath);
      const config = JSON.parse(original.run.configJson);
      delete config.pairwiseBodyHash;
      delete config.requirePairPolicy;
      let legacyId: number;
      let incompleteId: number;
      try {
        const old = {
          sampleRunId: sampleRes.sampleRunId, judgeModel: original.run.judgeModel, config,
          prompts: JSON.parse(original.run.promptsJson), skills: JSON.parse(original.run.skillsJson),
        };
        legacyId = db.createJudgeRun(old);
        incompleteId = db.createJudgeRun({ ...old, skills: [] });
        for (const screen of original.screens) db.upsertScreening({ ...screen, judgeRunId: legacyId });
        const pair = original.accepted[0]!;
        const raw = JSON.parse(pair.rawJson);
        delete raw.policy;
        db.upsertPair({ ...pair, judgeRunId: legacyId, rawJson: JSON.stringify(raw) });
        db.finishJudgeRun(legacyId, "interrupted", "stopped");
      } finally {
        db.close();
      }
      const options = { ...resumeOptions, judgeRunId: legacyId, reusePairs: true };
      await assert.rejects(runDpoJudgeWorkflow({ ...options, assets: changedRules }), /--sample-run/);
      await assert.rejects(runDpoJudgeWorkflow({ ...options, judgeRunId: incompleteId }), /--sample-run/);
      assert.equal(snapshot(legacyId).run.status, "interrupted");
      assert.equal(replays, 8);
      const result = await runDpoJudgeWorkflow({ ...options, judgeClient: fakeJudgeClient });
      assert.equal(result.screenedSamples, 0);
      assert.equal(result.acceptedPairs, 1);
      assert.ok(JSON.parse(snapshot(legacyId).run.configJson).pairwiseBodyHash);
      assert.equal(JSON.parse(snapshot(legacyId).accepted[0]!.rawJson).policy, undefined);
      await assert.rejects(runDpoJudgeWorkflow({
        ...options, allowSlightWin: true, callMaxAttempts: 1,
        judgeClient: { async execute() { throw Error("legacy interruption"); } },
      }), /legacy interruption/);
      assert.throws(() => snapshot(legacyId), /pair_policy_mismatch/);
      await runDpoJudgeWorkflow({ ...options, allowSlightWin: true, judgeClient: fakeJudgeClient });
      assert.equal(JSON.parse(snapshot(legacyId).accepted[0]!.rawJson).policy.allowSlightWin, true);
    });

    await t.test("a concurrent re-judge cannot change the checked delivery snapshot", () => {
      const writer = new DpoStore(dbPath);
      const reader = new DpoStore(dbPath, { readOnly: true });
      try {
        const config = JSON.parse(original.run.configJson);
        const id = writer.createJudgeRun({
          sampleRunId: sampleRes.sampleRunId, judgeModel: original.run.judgeModel, config,
          prompts: JSON.parse(original.run.promptsJson), skills: JSON.parse(original.run.skillsJson),
        });
        const pair = { ...original.accepted[0]!, judgeRunId: id };
        writer.upsertPair(pair);
        // Deterministically interleave a second WAL connection after validation and before selection.
        const bundles = reader.listAcceptedPairBundles(id, {
          get profile() {
            writer.resumeJudgeRun(id, { ...config, minScoreGap: 100 });
            writer.upsertPair({ ...pair, decision: "reject", rawJson: JSON.stringify({
              policy: { minScoreGap: 100, allowSlightWin: config.allowSlightWin },
            }) });
            return undefined;
          },
        });
        assert.equal(bundles.length, 1);
        assert.equal(reader.listAcceptedPairBundles(id).length, 0);
      } finally {
        reader.close();
        writer.close();
      }
    });

    const reviewOut = join(workDir, "review.md");
    const reviewRes = await runDpoReviewWorkflow({
      dbPath,
      judgeRunId: judgeRes.judgeRunId,
      outPath: reviewOut,
    });
    assert.equal(reviewRes.pairCount, 1);
    const reviewMd = readFileSync(reviewOut, "utf8");
    assert.ok(reviewMd.includes("DPO 人工盲评校准稿"));

    const exportOut = join(workDir, "dpo-train.jsonl");
    const exportRes = await runDpoExportWorkflow({
      dbPath,
      judgeRunId: judgeRes.judgeRunId,
      outPath: exportOut,
    });
    assert.equal(exportRes.trainCount, 1);

    const lines = readFileSync(exportOut, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    const record = JSON.parse(lines[0]!) as {
      messages: Array<{ role: string; content: string }>;
      rejected_response: string;
    };
    // History assistant turn has no <think>, final chosen and rejected_response preserve full <think> + answer.
    assert.equal(record.messages.length, 4);
    assert.equal(record.messages[1]!.content.includes("<think>"), false);
    assert.ok(record.messages[3]!.content.startsWith("<think>\n先区分主次矛盾"));
    assert.ok(record.rejected_response.startsWith("<think>\n从正反两方面来分析"));
    const legacy = new DpoStore(dbPath);
    try {
      const { pair } = legacy.listAcceptedPairBundles(judgeRes.judgeRunId)[0]!;
      const raw = JSON.parse(pair.rawJson);
      raw.reverse.margin = "tie";
      legacy.upsertPair({ ...pair, rawJson: JSON.stringify(raw) });
      assert.throws(() => legacy.listAcceptedPairBundles(judgeRes.judgeRunId), /margin/);
      assert.equal(legacy.completedPairs(judgeRes.judgeRunId).has(pair.promptId), false);
    } finally {
      legacy.close();
    }
    await runDpoJudgeWorkflow({ ...resumeOptions, reusePairs: true });
    assert.equal(replays, 10, "only the invalid pair needs both votes again");
    for (const workflow of [runDpoReviewWorkflow, runDpoExportWorkflow]) {
      await t.test(workflow.name + " rejects unknown runs", async () => {
        const outPath = workflow === runDpoReviewWorkflow ? reviewOut : exportOut;
        const before = readFileSync(outPath);
        await assert.rejects(workflow({ dbPath, outPath, judgeRunId: 999999 }), /judge_run_id=999999/);
        assert.deepEqual(readFileSync(outPath), before);
      });
    }
    for (const valOutPath of [exportOut, exportRes.manifestPath, dbPath + "-journal"]) {
      await t.test("reject output collision " + valOutPath, async () => {
        const before = readFileSync(exportOut);
        await assert.rejects(runDpoExportWorkflow({
          dbPath, outPath: exportOut, valRatio: 0.2, valOutPath,
        }), /output_path_conflict/);
        assert.deepEqual(readFileSync(exportOut), before);
      });
    }
    for (const workflow of [runDpoReviewWorkflow, runDpoExportWorkflow]) {
      await assert.rejects(workflow({ dbPath, outPath: dbPath }), /output_path_conflict/);
    }
    await t.test("an existing empty run can still be exported", async () => {
      const empty = new DpoStore(dbPath);
      let judgeRunId: number;
      try {
        judgeRunId = empty.createJudgeRun({
          sampleRunId: sampleRes.sampleRunId, judgeModel: "empty", config: {}, prompts: {}, skills: [],
        });
        empty.finishJudgeRun(judgeRunId, "completed");
      } finally {
        empty.close();
      }
      const outPath = join(workDir, "empty.jsonl");
      const result = await runDpoExportWorkflow({ dbPath, judgeRunId, outPath });
      assert.equal(result.trainCount, 0);
      assert.equal(readFileSync(outPath, "utf8"), "");
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("DPO resume retries only failed ordinals with the original sampling settings", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-resume-"));
  const dbPath = join(dir, "resume.sqlite");
  try {
    const store = new DpoStore(dbPath);
    try {
      store.insertPrompts([{
        sourceAttemptId: 1, sourceResultId: 1, sourceRunId: 1, sourceProfile: "medium",
        videoId: "fixture", videoKey: "fixture", turnNo: 1, turnCount: 1, history: [],
        question: "one", materialExcerpt: "", goldAnswer: "",
      }]);
    } finally {
      store.close();
    }
    let calls = 0;
    const first = await runDpoSampleWorkflow({
      questionClient,
      dbPath, modelId: "fixture", samplesPerPrompt: 3, concurrency: 1, callMaxAttempts: 1,
      temperature: 0.4, topP: 0.6, maxTokens: 321, systemPrompt: "original",
      sampler: async () => {
        if (++calls === 2) throw new Error("synthetic");
        return { rawContent: calls === 1 ? "" : "answer", separateReasoning: null };
      },
    });
    assert.deepEqual([first.brokenSamples, first.errorSamples, first.okSamples], [1, 1, 1]);
    const failed = new DpoStore(dbPath);
    try {
      failed.finishSampleRun(first.sampleRunId, "error", "synthetic");
    } finally {
      failed.close();
    }
    await t.test("cancelled resume records a fresh interruption", async () => {
      await assert.rejects(runDpoSampleWorkflow({
        questionClient,
        dbPath, sampleRunId: first.sampleRunId, signal: AbortSignal.abort(),
        sampler: async () => assert.fail("cancelled before sampling"),
      }), { code: "operation_aborted" });
      const cancelled = new DpoStore(dbPath, { readOnly: true });
      try {
        const run = cancelled.getSampleRun(first.sampleRunId)!;
        assert.equal(run.status, "interrupted");
        assert.notEqual(run.error, "synthetic");
        assert.ok(run.finishedAt);
      } finally {
        cancelled.close();
      }
    });
    const resumed = await runDpoSampleWorkflow({
      questionClient,
      dbPath, sampleRunId: first.sampleRunId, systemPrompt: "different", samplesPerPrompt: 7, callMaxAttempts: 1,
      sampler: async ({ temperature, topP, maxTokens, messages }) => {
        assert.deepEqual([temperature, topP, maxTokens, messages[0]?.content], [0.4, 0.6, 321, "original"]);
        return { rawContent: "recovered", separateReasoning: null };
      },
    });
    assert.deepEqual([resumed.attemptedSamples, resumed.skippedExisting, resumed.okSamples], [1, 2, 1]);
    const result = new DpoStore(dbPath);
    try {
      const rows = result.listSamplesForRun(first.sampleRunId);
      assert.deepEqual(rows.map(r => r.rawText), ["", "recovered", "answer"]);
      await t.test("sample resume clears errors", () => {
        const run = result.getSampleRun(first.sampleRunId)!;
        assert.equal(run.status, "completed");
        assert.equal(run.error, null);
        assert.ok(run.finishedAt);
      });
      await t.test("upsert returns the updated ordinal's id", () => {
        const next = { ...rows[0]!, sampleIndex: 3 };
        const id = result.upsertSample(next);
        assert.notEqual(result.upsertSample({ ...next, sampleIndex: 4 }), id);
        assert.equal(result.upsertSample({ ...next, answerText: "updated" }), id);
        assert.equal(result.listSamplesForRun(first.sampleRunId).length, 5);
      });
    } finally {
      result.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DPO rejects contradictory pairwise margins", () => {
  for (const winner of ["A", "B"]) {
    assert.throws(() => parseDpoPairwiseDecision(JSON.stringify({ winner, margin: "tie", reason: "x" })), /margin/);
  }
});
