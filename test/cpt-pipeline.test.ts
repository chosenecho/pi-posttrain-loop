import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runCli } from "../src/cli/index.js";
import {
  CptStore,
  assertNoHoldoutLeakage,
  checkRewriteRules,
  cleanSourceForV0,
  createCptClient,
  evaluateTierRules,
  getCptStatusWorkflow,
  isClusterHeldout,
  planSynthesisTopics,
  runCptExportWorkflow,
  runCptReviewWorkflow,
  runCptRewriteWorkflow,
  runCptSynthesizeWorkflow,
  runCptTierWorkflow,
  splitIntoSemanticWindows,
  splitV0ForExport,
} from "../src/cpt/index.js";
import type { EngineConfig } from "../src/engine/index.js";

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function startMockSseServer(
  t: TestContext,
  handler: (body: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => void,
): Promise<string> {
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      try {
        handler(JSON.parse(raw) as Record<string, unknown>, req, res);
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        }
        res.end(err instanceof Error ? err.stack ?? err.message : String(err));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  return `http://127.0.0.1:${addr.port}/v1`;
}

function sendSseCompletion(res: ServerResponse, text: string): void {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      id: "cmpl-cpt",
      object: "chat.completion.chunk",
      created: 1,
      model: "fixture-cpt",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: "cmpl-cpt",
      object: "chat.completion.chunk",
      created: 1,
      model: "fixture-cpt",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
}

function findClusterIdByHoldout(wantHeldout: boolean, salt = "weimingzi-cpt-heldout-v1"): string {
  for (let i = 1; i < 10_000; i++) {
    const cid = `c_test_${String(i).padStart(4, "0")}`;
    if (isClusterHeldout(cid, { ratio: 0.05, salt }) === wantHeldout) {
      return cid;
    }
  }
  throw new Error("Could not find test cluster ID");
}

test("CPT rules handle tier pre-filtering, v0 cleaning/splitting, long-doc semantic windows, and rewrite checks", () => {
  const songEval = evaluateTierRules({
    title: "【歌】秋之来去",
    content: "# 【歌】秋之来去\n\n" + "歌词段落内容测试。".repeat(60),
    char_count: 600,
  });
  assert.equal(songEval.autoDrop, true);
  assert.ok(songEval.matchedRules.includes("title_music"));

  const shortEval = evaluateTierRules({
    title: "【主义主义】短片",
    content: "# 【主义主义】短片\n\n只有很少几个字。",
    char_count: 20,
  });
  assert.equal(shortEval.autoDrop, true);
  assert.ok(shortEval.matchedRules.includes("too_short"));

  const lectureBody =
    "实践唯物主义不是站在世界之外静观客观规律的机械决定论，而是从现实的生产与消费资料出发把握人的社会关系。".repeat(15);
  const lectureEval = evaluateTierRules({
    title: "【主义主义】实践唯物主义导论",
    content: `# 【主义主义】实践唯物主义导论\n\n${lectureBody}`,
    char_count: lectureBody.length,
  });
  assert.equal(lectureEval.autoDrop, false);
  assert.equal(lectureEval.seriesHint, "主义主义");

  // v0 cleaning & export splitting
  const dirtySource = `# 【主义主义】实践唯物主义导论\n\n[00:12:34] 嗯嗯嗯嗯嗯\n\n${lectureBody}\n\n\n\n${lectureBody}`;
  const cleanedV0 = cleanSourceForV0(
    { title: "【主义主义】实践唯物主义导论", content: dirtySource, upload_date: "2024-03-01" },
    "主义主义",
  );
  assert.ok(cleanedV0.startsWith("# 【主义主义】实践唯物主义导论\n系列：主义主义 | 日期：2024-03-01\n\n"));
  assert.equal(cleanedV0.includes("[00:12:34]"), false);
  assert.equal(cleanedV0.includes("嗯嗯嗯嗯嗯"), false);

  const exportChunks = splitV0ForExport(cleanedV0, 1_100);
  assert.ok(exportChunks.length >= 2);
  assert.ok(exportChunks[0]!.includes("（第 1/"));
  assert.ok(exportChunks[1]!.includes("系列：主义主义 | 日期：2024-03-01"));

  // Semantic windowing on long document
  const longDoc = `# 【经典译读】逻辑学\n\n## 第一节 有与无\n\n${"纯有与纯无在抽象规定性上相互过渡，其真理在于生成运动。".repeat(30)}\n\n## 第二节 生成与定在\n\n${"生成并非空洞的折中，而是矛盾展开为定在的必然环节。".repeat(30)}`;
  const windows = splitIntoSemanticWindows(longDoc, {
    longThreshold: 1_000,
    targetWindowChars: 900,
    maxWindowChars: 1_200,
  });
  assert.ok(windows.length >= 2);
  assert.equal(windows[0]!.index, 1);
  assert.equal(windows[0]!.total, windows.length);

  // Rewrite metrics calculation (non-blocking: only empty output fails; quality judged by LLM Judge)
  const goodEssay =
    "实践唯物主义与旧唯物主义的根本分水岭，在于前者把对象理解为感性的人类实践活动，而非孤立直观的死物。机械决定论将人降格为被环境单向摆布的被动客体，因而无法解释历史主体的能动改造。".repeat(4);
  const passCheck = checkRewriteRules({
    view: "v1_essay",
    sourceChars: 600,
    outputText: goodEssay,
  });
  assert.equal(passCheck.passed, true);
  assert.ok(passCheck.metrics.compressionRatio > 0);

  const emptyFail = checkRewriteRules({
    view: "v1_essay",
    sourceChars: 600,
    outputText: "   \n  ",
  });
  assert.equal(emptyFail.passed, false);
  assert.ok(emptyFail.issues.some((i) => i.includes("输出为空")));

  const metaMetrics = checkRewriteRules({
    view: "v2_notes",
    sourceChars: 1_200,
    outputText:
      "本文主要讲述了唯物主义的核心观点。作者在视频中提到机械决定论的局限。" + goodEssay,
  });
  assert.equal(metaMetrics.passed, true);
  assert.equal(metaMetrics.metrics.metaCommentaryHits, 2);
});

test("CPT holdout partition is deterministic and enforces zero cluster leakage", () => {
  const clusterIds = Array.from({ length: 1_000 }, (_, i) => `c_cluster_${i}`);
  const firstHeldout = clusterIds.filter((cid) => isClusterHeldout(cid));
  const secondHeldout = clusterIds.filter((cid) => isClusterHeldout(cid));
  assert.deepEqual(firstHeldout, secondHeldout);
  assert.ok(firstHeldout.length >= 25 && firstHeldout.length <= 80);

  assert.doesNotThrow(() => assertNoHoldoutLeakage(["c_train_1", "c_train_2"], ["c_held_1"]));
  assert.throws(
    () => assertNoHoldoutLeakage(["c_train_1", "c_held_1"], ["c_held_1"]),
    /heldout 簇泄漏/,
  );
});

test("E2E CPT pipeline runs tier -> v0/v1/v2 rewrite (with multi-window & judge revise) -> review -> ms-swift export with strict holdout isolation", async (t) => {
  const dir = await tempDir(t, "cpt-e2e-");
  const dbPath = join(dir, "weimingzi-cpt.sqlite");

  const trainClusterA = findClusterIdByHoldout(false);
  const trainClusterB = findClusterIdByHoldout(false) === trainClusterA
    ? (() => {
        for (let i = 200; i < 500; i++) {
          const cid = `c_train_b_${i}`;
          if (!isClusterHeldout(cid)) return cid;
        }
        throw new Error("missing trainClusterB");
      })()
    : findClusterIdByHoldout(false);
  const heldoutCluster = findClusterIdByHoldout(true);

  const longSection1 = Array.from(
    { length: 12 },
    (_, i) =>
      `第${i + 1}点辨析：辩证法绝非庸俗的凡事都有两面式的端水折中，而是揭示事物内部第${i + 1}重矛盾如何推动概念与现实历史向前展开的方法。`,
  ).join("");
  const longSection2 = Array.from(
    { length: 12 },
    (_, i) =>
      `第${i + 1}步推演：在实践唯物主义视域下，主体并非悬浮于社会结构之外的旁观者，而是在第${i + 1}类生产资料与阶级分工关系中生成其历史行动能力。`,
  ).join("");
  const mediumObs = Array.from(
    { length: 10 },
    (_, i) =>
      `现实案例${i + 1}：观察现代平台用工结构不能停留在对个别商家的道德抱怨上，必须穿透第${i + 1}层算法计量、指标考核与劳动过程控制去理解劳动者处境。`,
  ).join("");

  const seedStore = new CptStore(dbPath);
  let mLongId = 0;
  let mMediumId = 0;
  let mHeldoutId = 0;
  try {
    seedStore.insertMaterials([
      {
        videoId: "BV1song000001",
        videoKey: "BV1song000001",
        clusterId: "c_song_drop",
        sourceGroup: "bili_23191782",
        title: "【歌】翻唱测试",
        uploadDate: "2023-01-01",
        content: "# 【歌】翻唱测试\n\n" + "唱歌歌词内容。".repeat(80),
      },
      {
        videoId: "BV1longA00001",
        videoKey: "BV1longA00001",
        clusterId: trainClusterA,
        sourceGroup: "bili_23191782",
        title: "【主义主义】辩证法与实践唯物主义",
        uploadDate: "2024-05-01",
        content: `# 【主义主义】辩证法与实践唯物主义\n\n## 第一讲 辩证法\n\n${longSection1}\n\n## 第二讲 实践主体\n\n${longSection2}`,
      },
      {
        videoId: "BV1medB000001",
        videoKey: "BV1medB000001",
        clusterId: trainClusterB,
        sourceGroup: "bili_23191782",
        title: "【现实观察】平台用工与算法控制",
        uploadDate: "2024-06-01",
        content: `# 【现实观察】平台用工与算法控制\n\n${mediumObs}`,
      },
      {
        videoId: "BV1heldA00001",
        videoKey: "BV1heldA00001",
        clusterId: heldoutCluster,
        sourceGroup: "bili_23191782",
        title: "【经典译读】康德先验分析论导读",
        uploadDate: "2024-07-01",
        content: `# 【经典译读】康德先验分析论导读\n\n${longSection1}`,
      },
    ]);
    const mats = seedStore.listMaterials();
    mLongId = mats.find((m) => m.video_id === "BV1longA00001")!.id;
    mMediumId = mats.find((m) => m.video_id === "BV1medB000001")!.id;
    mHeldoutId = mats.find((m) => m.video_id === "BV1heldA00001")!.id;
  } finally {
    seedStore.close();
  }

  let tierCalls = 0;
  let notesJudgeCalls = 0;
  let sawMultiWindowContinuation = false;
  let sawReviseFeedback = false;

  const extractText = (content: unknown): string => {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => (typeof part === "object" && part !== null && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
        .join("");
    }
    return "";
  };

  const baseUrl = await startMockSseServer(t, (body, _req, res) => {
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    const sys = extractText(messages.find((m) => m.role === "system")?.content);
    const userRaw = extractText(messages.find((m) => m.role === "user")?.content) || "{}";
    const payload = JSON.parse(userRaw) as Record<string, unknown>;

    // Verify decoupled prompt/skill invariant: SKILL.md content enters payload.skill, never systemPrompt
    assert.equal(typeof payload.skill, "string");
    assert.equal(sys.includes("# CPT 语料价值分层标准（cpt-tier）"), false);
    assert.equal(sys.includes("# CPT 书面化精炼稿改写规范（v1_essay）"), false);
    assert.equal(sys.includes("# CPT 概念与论证框架笔记规范（v2_notes）"), false);
    assert.equal(sys.includes("# CPT 改写质检验收标准（cpt-judge）"), false);

    if (sys.includes("CPT 语料价值分层 Agent")) {
      tierCalls++;
      const title = String(payload.title ?? "");
      assert.equal(title.includes("【歌】"), false, "rule-dropped material must not call LLM");
      if (title.includes("现实观察")) {
        sendSseCompletion(
          res,
          JSON.stringify({
            tier: "B",
            series: "现实观察",
            topics: ["平台用工", "劳动控制"],
            reason: "有完整论点的现实结构观察。",
          }),
        );
        return;
      }
      sendSseCompletion(
        res,
        JSON.stringify({
          tier: "A",
          series: payload.seriesHint ?? "经典译读",
          topics: ["辩证法", "实践唯物主义"],
          reason: "高密度核心哲学理论长讲。",
        }),
      );
      return;
    }

    if (sys.includes("CPT 无指令纯文本改写 Agent")) {
      const view = String(payload.view);
      const winIdx = Number(payload.windowIndex ?? 1);
      const totalWins = Number(payload.totalWindows ?? 1);
      if (totalWins > 1 && winIdx > 1 && typeof payload.previousContext === "string" && payload.previousContext.length > 0) {
        sawMultiWindowContinuation = true;
      }
      if (typeof payload.feedback === "string" && payload.feedback.length > 0) {
        sawReviseFeedback = true;
      }

      if (view === "v1_essay") {
        const paragraphs = [
          `第${winIdx}节先界定核心命题：辩证法不是凡事都有两面的庸俗折中，而是从现实矛盾的展开机制中把握概念与历史的运动规律，并识别表面现象背后的结构性对立。`,
          `进一步看结构约束（窗口${winIdx}/${totalWins}）：主体是在具体的生产资料与社会分工结构中生成改造现实的行动能力，而非悬浮于世界之外做静态旁观或抽象评判。`,
          `最后落回实践边界（段序${winIdx}）：任何脱离真实生产关系、阶级分工与历史条件的抽象道德批判，都只能停留在观念内部的自我循环之中而无法触及现实症结。`,
        ];
        sendSseCompletion(res, paragraphs.join("\n\n"));
        return;
      }

      // v2_notes
      const noteText = [
        `## 第${winIdx}部分 核心命题与概念界定`,
        `窗口${winIdx}界定：实践唯物主义将认识与改造统一于具体的历史生产活动，拒绝把社会规律简化为外在于人的机械宿命。`,
        "",
        `## 第${winIdx}部分 关键概念辨析`,
        `窗口${winIdx}辨析：辩证法与庸俗折中主义的分界在于前者追踪矛盾展开的内在必然性，后者用各打五十大板掩盖主次矛盾。`,
        "",
        `## 第${winIdx}部分 批判靶点与适用边界`,
        `窗口${winIdx}边界：脱离具体生产资料与阶级分工谈论抽象道德或抽象主体自由，必然滑向空洞的观念论幻觉。`,
      ].join("\n");
      sendSseCompletion(res, noteText);
      return;
    }

    if (sys.includes("CPT 改写质检 Agent")) {
      const view = String(payload.view);
      if (view === "v2_notes") {
        notesJudgeCalls++;
        if (notesJudgeCalls === 1) {
          sendSseCompletion(
            res,
            JSON.stringify({
              decision: "revise",
              issues: ["概念辨析层次可进一步压实"],
              feedback: "请把辩证法与庸俗折中主义的界限再写透一层，保持零元话语。",
            }),
          );
          return;
        }
      }
      sendSseCompletion(res, JSON.stringify({ decision: "pass", issues: [], feedback: "" }));
      return;
    }

    throw new Error(`Unexpected prompt: ${sys.slice(0, 60)}`);
  });

  const cfg: EngineConfig = {
    endpoint: {
      baseUrl,
      modelId: "fixture-cpt",
      apiKey: "test-key",
      contextWindow: 131_072,
      minIntervalMs: 0,
    },
    maxTokens: 2048,
    timeoutMs: 10_000,
    thinkingLevel: "off",
  };
  const client = createCptClient({ writer: cfg, judge: cfg });

  // 1. Tiering: 1 rule-dropped + 3 LLM-tiered
  const tierRes = await runCptTierWorkflow({
    dbPath,
    concurrency: 2,
    callRetryDelayMs: 0,
    client,
  });
  assert.equal(tierRes.selectedMaterials, 4);
  assert.equal(tierRes.ruleDropped, 1);
  assert.equal(tierRes.llmTiered, 3);
  assert.equal(tierCalls, 3);
  assert.deepEqual(tierRes.byTier, { A: 2, B: 1, drop: 1 });

  // Tier choices also resume independently; switching back restores the original decisions.
  const altTier = await runCptTierWorkflow({ dbPath, client, limit: 1, tierSkillPath:
    "skills/cpt-tier/SKILL.md,skills/production/style/SKILL.md" });
  assert.notEqual(altTier.combo, tierRes.combo);
  assert.equal(altTier.ruleDropped, 1);
  // Only the first (dropped) material has been classified under B.
  const source = { dbPath, view: "v0_source" as const, force: true };
  assert.equal((await runCptRewriteWorkflow(source)).selectedMaterials, 0);
  assert.equal(getCptStatusWorkflow({ dbPath }).summary?.tieredMaterials, 1);
  await assert.rejects(runCptRewriteWorkflow({ ...source, tierCombo: "unknown" }), /tier-combo/);
  const explicit = await runCptRewriteWorkflow({ ...source, tierCombo: tierRes.combo });
  assert.equal(explicit.passed, 3);
  assert.equal((await runCptRewriteWorkflow(source)).selectedMaterials, 0);
  const originalTier = await runCptTierWorkflow({ dbPath, client });
  assert.equal(originalTier.selectedMaterials, 0);
  assert.equal(tierCalls, 3);
  const activeTiers = new DatabaseSync(dbPath, {readOnly:true});
  try {
    assert.equal(activeTiers.prepare("SELECT count(*) AS n FROM material_tiers WHERE run_id=?").get(tierRes.runId)?.n, 4);
  } finally { activeTiers.close(); }

  // 2. v0_source deterministic cleaning (0 LLM calls)
  const v0Res = await runCptRewriteWorkflow({
    dbPath,
    view: "v0_source",
    tiers: ["A", "B"],
  });
  assert.equal(v0Res.selectedMaterials, 0);
  assert.equal(v0Res.tierCombo, tierRes.combo);
  assert.equal(v0Res.dropped, 0);

  // 3. v1_essay with low longThreshold to exercise multi-window continuation on mLongId
  const v1Res = await runCptRewriteWorkflow({
    dbPath,
    view: "v1_essay",
    tiers: ["A", "B"],
    longThreshold: 900,
    windowChars: 550,
    concurrency: 2,
    callRetryDelayMs: 0,
    client,
  });
  assert.equal(v1Res.selectedMaterials, 3);
  assert.equal(v1Res.passed, 3, `v1Res=${JSON.stringify(v1Res)}`);
  assert.equal(sawMultiWindowContinuation, true, "long doc must trigger multi-window previousContext");

  // Changing the ordered rules should not require --force or replace the first variant.
  const variant = { dbPath, view: "v1_essay" as const, tiers: ["A" as const, "B" as const],
    longThreshold: 900, windowChars: 550, concurrency: 2, callRetryDelayMs: 0, client };
  // The previous release stored the skill combo but no tierCombo.
  const oldRewrite = new DatabaseSync(dbPath);
  try {
    oldRewrite.prepare("UPDATE cpt_runs SET config_json=json_remove(config_json,'$.tierCombo') WHERE id=?")
      .run(v1Res.runId);
  } finally { oldRewrite.close(); }
  assert.equal((await runCptRewriteWorkflow(variant)).selectedMaterials, 0);
  const alt = await runCptRewriteWorkflow({ ...variant,
    rewriteSkillPath: "skills/cpt-rewrite-essay/SKILL.md,skills/production/style/SKILL.md" });
  assert.notEqual(alt.combo, v1Res.combo);
  assert.equal(alt.passed, 3);
  assert.equal((await runCptRewriteWorkflow(variant)).selectedMaterials, 0);
  const variants = new CptStore(dbPath, { readOnly: true });
  try {
    for (const v of [v1Res, alt]) {
      const matches = variants.listPassedRewrites({combo:v.combo});
      assert.equal(matches.length,3);
      assert.ok(matches.every(row=>row.rewrite.run_id===v.runId));
    }
  } finally { variants.close(); }

  // 4. v2_notes (Tier-A only) with 1 revise -> pass cycle
  const v2ReviewMd = join(dir, "pilot-v2.md");
  const v2Res = await runCptRewriteWorkflow({
    dbPath,
    view: "v2_notes",
    tiers: ["A"],
    maxRevisions: 2,
    concurrency: 1,
    callRetryDelayMs: 0,
    reviewMdPath: v2ReviewMd,
    client,
  });
  assert.equal(v2Res.selectedMaterials, 2);
  assert.equal(v2Res.passed, 2);
  assert.equal(sawReviseFeedback, true, "judge revise must feed back into rewrite retry");
  const reviewContent = await readFile(v2ReviewMd, "utf8");
  assert.match(reviewContent, /CPT Pilot 人工盲审稿/);

  // 5. Both legacy syntheses must be excluded: one has a B source, the other touches holdout.
  const synStore = new CptStore(dbPath);
  try {
    const synRunId = synStore.createRun({ kind: "synthesize" });
    const pureTrainSynId = synStore.createSynthesis({
      runId: synRunId,
      topicKey: "pure-train-topic",
      topicTitle: "实践唯物主义与平台劳动",
      sourceMaterialIds: [mLongId, mMediumId],
      content: "跨篇主题综述：仅由训练集簇构成的高密度综合文本。".repeat(8),
    });
    synStore.recordSynthesisJudge({ synthesisId: pureTrainSynId, verdict: "pass", issues: [], feedback: "" });

    const leakedSynId = synStore.createSynthesis({
      runId: synRunId,
      topicKey: "heldout-touching-topic",
      topicTitle: "含留出簇的跨篇综述",
      sourceMaterialIds: [mLongId, mHeldoutId],
      content: "包含留出簇的综述必须在导出时自动排除。".repeat(8),
    });
    synStore.recordSynthesisJudge({ synthesisId: leakedSynId, verdict: "pass", issues: [], feedback: "" });
    synStore.finishRun(synRunId, "completed");
  } finally {
    synStore.close();
  }

  // 6. Export with deterministic holdout & ms-swift format check
  const trainOut = join(dir, "weimingzi-domain.train.jsonl");
  const heldoutOut = join(dir, "weimingzi-heldout.jsonl");
  const exportRes = await runCptExportWorkflow({
    dbPath,
    outPath: trainOut,
    heldoutOutPath: heldoutOut,
    heldoutRatio: 0.05,
    shuffle: true,
    seed: 42,
  });

  assert.equal(exportRes.framework, "ms-swift");
  assert.equal(exportRes.heldoutClusters, 1);
  assert.equal(exportRes.trainClusters, 2);
  assert.equal(exportRes.excludedSynthesesByHoldout, 1);
  assert.equal(exportRes.heldoutRecords, 1);
  // mLongId (v0 + v1 + v2) and mMediumId (v0 + v1).
  assert.equal(exportRes.trainRecords, 5);

  const trainLines = (await readFile(trainOut, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(trainLines.length, 5);
  assert.ok(trainLines.every(row => row.view !== "v3_synthesis"));
  for (const row of trainLines) {
    assert.equal(typeof row.text, "string");
    assert.ok((row.text as string).length > 0);
    assert.notEqual(row.cluster_id, heldoutCluster);
  }

  const heldoutLines = (await readFile(heldoutOut, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(heldoutLines.length, 1);
  assert.equal(heldoutLines[0]!.cluster_id, heldoutCluster);
  assert.equal(heldoutLines[0]!.view, "v0_source");

  const manifest = JSON.parse(await readFile(exportRes.manifestOut, "utf8")) as {
    framework: string;
    datasetFormat: { column: string; commandHint: string };
    stats: { heldoutOverlap: number; excludedSynthesesByHoldout: number };
  };
  assert.equal(manifest.framework, "ms-swift");
  assert.equal(manifest.datasetFormat.column, "text");
  assert.match(manifest.datasetFormat.commandHint, /swift pt/);
  assert.equal(manifest.stats.heldoutOverlap, 0);
  assert.equal(manifest.stats.excludedSynthesesByHoldout, 1);

  // Another scope needs its own v0 even when this material already passed under A.
  const partial = await runCptTierWorkflow({ dbPath, client, limit: 1,
    tierSkillPath: "skills/cpt-tier/SKILL.md,skills/production/style/SKILL.md" });
  assert.equal(partial.llmTiered, 1);
  const v0B = await runCptRewriteWorkflow({ dbPath, view: "v0_source" });
  assert.equal(v0B.passed, 1);
  assert.equal((await runCptRewriteWorkflow({ dbPath, view: "v0_source" })).selectedMaterials, 0);
  const exportB = await runCptExportWorkflow({ dbPath, combo: v0B.combo,
    outPath: join(dir, "b.jsonl"), heldoutOutPath: join(dir, "b-heldout.jsonl") });
  assert.equal(exportB.trainRecords, 1);
  assert.equal(exportB.heldoutRecords, 0);
  const oldExport = await runCptExportWorkflow({ dbPath, tierCombo: tierRes.combo, combo: v1Res.combo,
    outPath: join(dir, "old.jsonl"), heldoutOutPath: join(dir, "old-heldout.jsonl") });
  assert.equal(oldExport.trainRecords, 2);
  assert.equal((await runCptRewriteWorkflow({ ...variant, tierCombo: tierRes.combo })).selectedMaterials, 0);
  assert.equal((await runCptTierWorkflow({ dbPath, client })).selectedMaterials, 0);

  // 7. Standalone review workflow & CLI validation checks
  const standaloneReview = await runCptReviewWorkflow({
    dbPath,
    views: ["v1_essay", "v2_notes"],
    limit: 5,
    outPath: join(dir, "standalone-review.md"),
  });
  assert.equal(standaloneReview.count, 5);

  await assert.rejects(runCli(["cpt", "textbook", "status"]), /textbook 语料集的 CPT 制作流程尚未实现/);
  await assert.rejects(runCli(["cpt", "weimingzi", "rewrite", "--db", dbPath]), /必须指定单个 --view/);
  await assert.rejects(runCli(["cpt", "weimingzi", "unknown"]), /未知 cpt weimingzi 动作/);
});

test("v3_synthesis workflow clusters Tier-A v2_notes, excludes heldout upfront, runs judge revise->pass, and exports cleanly", async (t) => {
  const dir = await tempDir(t, "cpt-synth-e2e-");
  const dbPath = join(dir, "weimingzi-cpt.sqlite");

  const trainClusters: string[] = [];
  for (let i = 1; i < 500 && trainClusters.length < 3; i++) {
    const cid = `c_syn_train_${i}`;
    if (!isClusterHeldout(cid, { ratio: 0.05 })) trainClusters.push(cid);
  }
  const heldoutCluster = findClusterIdByHoldout(true);

  const seedStore = new CptStore(dbPath);
  try {
    const items = [
      { videoId: "BV1syn000001", clusterId: trainClusters[0]!, title: "【主义主义】辩证法导论", date: "2022-01-01" },
      { videoId: "BV1syn000002", clusterId: trainClusters[1]!, title: "【经典译读】逻辑学与辩证法", date: "2023-05-01" },
      { videoId: "BV1syn000003", clusterId: trainClusters[2]!, title: "【自学课堂】辩证法的历险", date: "2024-09-01" },
      { videoId: "BV1synHeld01", clusterId: heldoutCluster, title: "【经典译读】留出簇辩证法", date: "2025-01-01" },
    ];
    seedStore.insertMaterials(
      items.map((it) => ({
        videoId: it.videoId,
        videoKey: it.videoId,
        clusterId: it.clusterId,
        sourceGroup: "bili_23191782",
        title: it.title,
        uploadDate: it.date,
        content: `# ${it.title}\n\n` + "辩证法与实践唯物主义核心论证内容。".repeat(25),
      })),
    );
    const tierRun = seedStore.createRun({ kind: "tier", config: { combo: "tier-a" } });
    const rwRun = seedStore.createRun({ kind: "rewrite", config: { combo: "old-notes", view: "v2_notes" } });
    for (const mat of seedStore.listMaterials()) {
      seedStore.upsertMaterialTier({
        materialId: mat.id,
        runId: tierRun,
        tier: "A",
        series: "主义主义",
        topics: ["辩证法", "实践唯物主义"],
        reason: "核心理论课",
      });
      const rwId = seedStore.createRewrite({
        materialId: mat.id,
        runId: rwRun,
        view: "v2_notes",
        status: "draft",
        content: `## 核心命题\n- ${mat.title} 指出辩证法不是折中主义，而是矛盾展开运动。\n\n## 概念辨析\n- **辩证法 vs 折中主义**：前者揭示矛盾必然性。`,
      });
      seedStore.recordRewriteJudge({ rewriteId: rwId, verdict: "pass", issues: [], feedback: "" });
    }
    seedStore.finishRun(tierRun, "completed");
    seedStore.finishRun(rwRun, "completed");
  } finally {
    seedStore.close();
  }

  // Dry-run clustering should exclude heldoutCluster upfront and keep 3 train sources
  const dryRes = await runCptSynthesizeWorkflow({
    dbPath,
    dryRun: true,
    minSources: 3,
    maxSources: 6,
  });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.candidateTopics, 2);
  assert.equal(dryRes.plans[0]!.sourceCount, 3);
  assert.equal(
    dryRes.plans[0]!.sourceTitles.some((title) => title.includes("留出簇")),
    false,
    "heldout cluster must be excluded from synthesis planning by default",
  );

  // Verify pure planner helper directly
  const roStore = new CptStore(dbPath, { readOnly: true });
  try {
    const notes = roStore.listPassedRewrites({ views: ["v2_notes"], tiers: ["A"] });
    const plansWithHeldout = planSynthesisTopics(notes, { excludeHeldout: false, minSources: 3 });
    assert.equal(plansWithHeldout[0]!.sources.length, 4);
  } finally {
    roStore.close();
  }

  let judgeCalls = 0;
  let sawRevise = false;
  let firstSkill: string | undefined;
  const extractText = (content: unknown): string => {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => (typeof part === "object" && part !== null && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
        .join("");
    }
    return "";
  };

  const baseUrl = await startMockSseServer(t, (body, _req, res) => {
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    const sys = extractText(messages.find((m) => m.role === "system")?.content);
    const payload = JSON.parse(extractText(messages.find((m) => m.role === "user")?.content) || "{}") as Record<string, unknown>;
    assert.equal(typeof payload.skill, "string");
    assert.equal(sys.includes("# CPT 跨篇主题综述规范（v3_synthesis）"), false);

    if (sys.includes("CPT 跨篇主题综述 Agent")) {
      firstSkill ??= String(payload.skill);
      if (typeof payload.feedback === "string" && payload.feedback.length > 0) sawRevise = true;
      sendSseCompletion(
        res,
        `# ${payload.skill === firstSkill ? "组合甲" : "组合乙"}${String(payload.topicTitle)}专题综述\n\n## 问题域与概念谱系\n从早期导论到逻辑学译读再到辩证法的历险，辩证法始终被界定为矛盾展开的内在运动。\n\n## 视角推进与批判边界\n不同阶段分别针对庸俗折中主义与机械决定论展开批判，强调实践活动的历史中介性。`,
      );
      return;
    }
    if (sys.includes("CPT 改写质检 Agent")) {
      judgeCalls++;
      if (judgeCalls === 1) {
        sendSseCompletion(
          res,
          JSON.stringify({ decision: "revise", issues: ["可进一步凸显跨年份推进"], feedback: "请显性写出跨阶段视角推进。" }),
        );
        return;
      }
      sendSseCompletion(res, JSON.stringify({ decision: "pass", issues: [], feedback: "" }));
      return;
    }
    throw new Error(`Unexpected prompt: ${sys.slice(0, 50)}`);
  });

  const cfg: EngineConfig = {
    endpoint: { baseUrl, modelId: "fixture-cpt", apiKey: "test-key", contextWindow: 131_072, minIntervalMs: 0 },
    maxTokens: 2048,
    timeoutMs: 10_000,
    thinkingLevel: "off",
  };
  const client = createCptClient({ writer: cfg, judge: cfg });

  const reviewMd = join(dir, "synth-review.md");
  const options = { dbPath, concurrency: 1, callRetryDelayMs: 0, client };
  const synthRes = await runCptSynthesizeWorkflow({ ...options, reviewMdPath: reviewMd });
  assert.equal(synthRes.passed, 2);
  assert.equal(synthRes.errors, 0);

  // Simulate 39beb58: tier, rewrite and synthesis all have combo but no tierCombo.
  const old = new DatabaseSync(dbPath);
  try {
    old.prepare("UPDATE cpt_runs SET config_json=json_remove(config_json,'$.tierCombo') WHERE id=?")
      .run(synthRes.runId!);
  } finally { old.close(); }
  const interrupted = new CptStore(dbPath);
  try {
    const run = interrupted.createRun({ kind: "tier", config: { combo: "empty" } });
    interrupted.finishRun(run, "interrupted");
  } finally { interrupted.close(); }
  assert.equal((await runCptSynthesizeWorkflow({ ...options, force: true, dryRun: true })).candidateTopics, 0);
  assert.equal((await runCptSynthesizeWorkflow({ ...options, tierCombo: "tier-a" })).selectedTopics, 0);
  const back = new CptStore(dbPath);
  try {
    back.finishRun(back.createRun({ kind: "tier", config: { combo: "tier-a" } }), "completed");
  } finally { back.close(); }

  const other = await runCptSynthesizeWorkflow({ ...options,
    synthesizeSkillPath: "skills/cpt-synthesize/SKILL.md,skills/production/style/SKILL.md" });
  assert.notEqual(other.combo, synthRes.combo);
  assert.equal(other.passed, 2);
  const previous = await runCptSynthesizeWorkflow(options);
  assert.equal(previous.combo, synthRes.combo);
  assert.equal(previous.selectedTopics, 0);
  assert.equal(judgeCalls, 5);

  for (const [variant, marker] of [[synthRes, "组合甲"], [other, "组合乙"]] as const) {
    const outPath = join(dir, marker + ".jsonl");
    const heldoutOutPath = join(dir, marker + "-heldout.jsonl");
    const result = await runCptExportWorkflow({ dbPath, combo: variant.combo, outPath, heldoutOutPath });
    assert.equal(result.trainRecords, 2);
    assert.equal(result.trainClusters, 3);
    assert.equal(result.heldoutRecords, 0);
    assert.equal(result.excludedSynthesesByHoldout, 0);
    assert.equal(await readFile(heldoutOutPath, "utf8"), "");
    const lines = (await readFile(outPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.ok(lines.every(row => row.view === "v3_synthesis" && row.text.includes(marker)));
    for (const topic of ["辩证法", "实践唯物主义"]) {
      assert.ok(lines.some(row => row.text.includes(marker + topic)));
    }
    const manifest = JSON.parse(await readFile(result.manifestOut, "utf8"));
    assert.equal(manifest.filterPolicy.tierCombo, "tier-a");
    assert.equal(manifest.filterPolicy.combo, variant.combo);
    assert.equal(manifest.stats.heldoutOverlap, 0);
  }
  assert.equal(sawRevise, true);
  assert.match(await readFile(reviewMd, "utf8"), /CPT 跨篇主题综述盲审稿/);

  const changed = new CptStore(dbPath);
  try {
    const runId = changed.createRun({ kind: "tier", config: { combo: "tier-a" } });
    const source = changed.listMaterials().find(m => m.cluster_id === trainClusters[0])!;
    changed.upsertMaterialTier({ runId, materialId: source.id, tier: "B", reason: "降级" });
    changed.finishRun(runId, "completed");
    assert.equal(changed.listPassedSynthesisTopicKeys(synthRes.combo).size, 0);
  } finally { changed.close(); }
  await assert.rejects(runCptExportWorkflow({ dbPath, combo: synthRes.combo,
    outPath: join(dir, "组合甲.jsonl"), heldoutOutPath: null }), /没有可导出/);
});

test("CPT status can inspect a material-only seed without creating run tables", async t => {
  const dbPath = join(await tempDir(t, "cpt-seed-"), "test.sqlite");
  const seed = new DatabaseSync(dbPath);
  try {
    seed.exec("CREATE TABLE materials(video_key, cluster_id, char_count); INSERT INTO materials VALUES ('v','c',10)");
  } finally { seed.close(); }
  const before = await readFile(dbPath);
  const status = getCptStatusWorkflow({ dbPath });
  assert.equal(status.tierCombo, "legacy");
  assert.deepEqual(status.combinations, []);
  assert.equal(status.summary?.totalMaterials, 1);
  assert.deepEqual(await readFile(dbPath), before);
});

test("unversioned CPT decisions remain exportable after switching to a named tier combo", async t => {
  const dir = await tempDir(t, "cpt-legacy-");
  const dbPath = join(dir, "test.sqlite");
  const store = new CptStore(dbPath);
  try {
    store.insertMaterials([{ videoId: "old", videoKey: "old", clusterId: findClusterIdByHoldout(false),
      sourceGroup: "mock", title: "旧材料", uploadDate: "2024-01-01", content: "旧材料正文。".repeat(100) }]);
    const materialId = store.listMaterials()[0]!.id;
    const runId = store.createRun({ kind: "tier" });
    store.upsertMaterialTier({ materialId, runId, tier: "A", reason: "old" });
    store.finishRun(runId, "completed");
    const rewrite = store.createRun({ kind: "rewrite" });
    store.createRewrite({ materialId, runId: rewrite, view: "v0_source", status: "pass", content: "旧稿" });
    store.finishRun(rewrite, "completed");
  } finally { store.close(); }

  const old = new DatabaseSync(dbPath);
  try { old.exec("DROP TABLE tier_choices"); } finally { old.close(); }
  assert.equal(getCptStatusWorkflow({ dbPath }).summary?.byTier.A, 1);
  const next = new CptStore(dbPath);
  try {
    const materialId = next.listMaterials()[0]!.id;
    const runId = next.createRun({ kind: "tier", config: { combo: "new" } });
    next.upsertMaterialTier({ materialId, runId, tier: "drop", reason: "new" });
    next.finishRun(runId, "completed");
    assert.equal(next.listPassedRewrites().length, 0);
  } finally { next.close(); }
  const output = { dbPath, outPath: join(dir, "legacy.jsonl"), heldoutOutPath: join(dir, "heldout.jsonl") };
  await runCptExportWorkflow({ ...output, tierCombo: "legacy" });
  await assert.rejects(runCptExportWorkflow(output), /没有可导出/);
  assert.equal(JSON.parse(await readFile(output.outPath, "utf8")).tier, "A");
  const files = [output.outPath, output.heldoutOutPath, output.outPath + ".manifest.json"];
  const bytes = () => Promise.all(files.map(path => readFile(path)));
  const before = await bytes();
  const rerun = new CptStore(dbPath);
  try {
    const materialId = rerun.listMaterials()[0]!.id;
    const runId = rerun.createRun({ kind: "tier" });
    rerun.upsertMaterialTier({ materialId, runId, tier: "drop", reason: "重新淘汰" });
    rerun.finishRun(runId, "completed");
  } finally { rerun.close(); }
  await assert.rejects(runCptExportWorkflow({ ...output, tierCombo: "legacy" }), /没有可导出/);
  assert.deepEqual(await bytes(), before);
});

test("CPT retries parse errors independently of the revision budget and records every attempt", async t => {
  const dbPath = join(await tempDir(t, "cpt-retry-"), "test.sqlite");
  const store = new CptStore(dbPath);
  try {
    store.insertMaterials([{
      videoId: "fixture", videoKey: "fixture", clusterId: "fixture", sourceGroup: "mock",
      title: "社会实践", uploadDate: "2024-01-01", content: "劳动与社会实践。".repeat(100),
    }]);
  } finally {
    store.close();
  }
  const revise = JSON.stringify({ decision: "revise", issues: ["短"], feedback: "补充论据" });
  const tierA = JSON.stringify({ tier: "A", topics: ["社会"], reason: "fixture" });
  const replies = ["bad json", tierA, "短", revise, "第二稿", revise];
  const calls: Record<string, unknown>[] = [];
  const options = {
    dbPath, callMaxAttempts: 2, callRetryDelayMs: 0,
    client: {
      async execute({ input }: { input: Record<string, unknown> }) {
        calls.push(input);
        return { text: replies.shift()!, toolSteps: [], toolAttempts: [], durationMs: 1 };
      },
    },
  };
  const tier = await runCptTierWorkflow(options);
  assert.equal(tier.llmTiered, 1);
  const rewrite = await runCptRewriteWorkflow({ ...options, view: "v1_essay", maxRevisions: 1, useLlmJudge: true });
  assert.deepEqual([rewrite.dropped, rewrite.errors, rewrite.totalWindowsProcessed], [1, 0, 2]);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[4]?.previousOutput, "短");
  assert.equal(calls[4]?.feedback, "补充论据");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const statuses = (sql: string) => db.prepare(sql).all().map(row => row.status);
    assert.deepEqual(statuses("SELECT status FROM model_calls ORDER BY id"), ["error", ...Array(5).fill("completed")]);
    assert.deepEqual(statuses("SELECT status FROM rewrites ORDER BY id"), ["revise", "revise"]);
  } finally {
    db.close();
  }
});
