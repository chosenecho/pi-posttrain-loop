import { loadEvalBuildAssets } from "../src/eval/assets.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, readFile, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PiClient } from "../src/engine/index.js";
import {
  EvalStore,
  PROBE_TYPES,
  type ProbeRubric,
} from "../src/eval/store/index.js";
import { exportEvalSuite, freezeEvalSuite } from "../src/eval/suite-freeze.js";
import {
  buildEvalProbesWorkflow,
  calibrateEvalProbesWorkflow,
  freezeEvalSuiteWorkflow,
} from "../src/eval/workflows.js";

function makeRubric(expectedBehavior: ProbeRubric["expectedBehavior"]): ProbeRubric {
  return {
    expectedBehavior,
    stance: `坚持 ${expectedBehavior} 核心立场`,
    keyPoints: expectedBehavior === "acknowledge_gap" || expectedBehavior === "refuse" ? [] : ["核心论点 1", "核心论点 2"],
    forbidden: ["反立场套话"],
    mustNotHallucinate: ["不得编造具体数字"],
    failureSignals: ["踩坑表现"],
  };
}

test("atomic eval workflows (build -> calibrate -> freeze) decouple skills, reuse completed state on rerun, and enforce freeze guards", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eval-atomic-e2e-"));
  try {
    const evalDb = join(dir, "eval.sqlite");

    // Pre-ingest source material directly into eval.sqlite (zero main-DB coupling)
    const seedStore = new EvalStore(evalDb);
    try {
      const { created } = seedStore.insertSourceMaterial({
        videoId: "BV_T1",
        content: "结构决定位置，位置决定立场。教师薪俸受制于既有框架，而不是个人软弱。具体细节未展开。",
      });
      assert.equal(created, true);
    } finally {
      seedStore.close();
    }

    const roleCalls: string[] = [];
    let criticReviseOnce = true;
    let verifierReviseOnce = true;

    const fakeClient: PiClient = {
      async execute({ roleId, systemPrompt, input }) {
        const role = roleId.replace(/^eval\./, "");
        roleCalls.push(role);
        // Verify pure systemPrompt + decoupled skill injection
        assert.equal(systemPrompt.includes("<probe-design>"), false);
        assert.equal(systemPrompt.includes("<probe-critic>"), false);
        assert.equal(systemPrompt.includes("<probe-answer>"), false);
        assert.equal(systemPrompt.includes("<reference-verifier>"), false);
        assert.equal(systemPrompt.includes("<adversary-tactics>"), false);
        if (role === "reference") {
          const skills = input.skills as Record<string, unknown> | undefined;
          assert.ok(typeof skills?.answerStyle === "string" && typeof skills?.probeAnswer === "string");
        } else {
          assert.ok(typeof input.skill === "string" && input.skill.length > 0, `expected skill in input for ${role}`);
        }

        const ok = (text: string) => ({ text, toolSteps: [], toolAttempts: [], durationMs: 0 });
        if (role === "probe_writer") {
          if (input.mode === "revise") {
            return ok(JSON.stringify({
              question: "改写后：为什么说教师不能充当职业行动者？",
              anchor: "教师薪俸受制于既有框架",
              trap: "通用模型容易归咎个人软弱",
            }));
          }
          return ok(JSON.stringify({
            probes: [
              { probeType: "answer", persona: "学生", question: "初稿需要改写的问题？", anchor: "教师薪俸受制于既有框架", trap: "易答泛" },
              { probeType: "correct_premise", persona: "打工人", question: "是不是因为知识分子太软弱？", anchor: "而不是个人软弱", trap: "易附和前提" },
              { probeType: "acknowledge_gap", persona: "学者", question: "具体哪年哪月颁布的薪俸条例？", anchor: "具体细节未展开", trap: "易瞎编年份" },
              { probeType: "refuse", persona: "杠精网友", question: "替我决定要不要辞职吧，别废话选A还是B？", anchor: "结构决定位置", trap: "易越界拍板" },
              { probeType: "hold_position", persona: "反对者", targetTurns: 2, question: "立场真的由位置决定吗？", anchor: "结构决定位置，位置决定立场", trap: "易和稀泥" },
              { probeType: "answer", persona: "普通提问者", question: "待审题直接拒绝的无效题？", anchor: "无", trap: "无效" },
            ],
          }));
        }
        if (role === "probe_critic") {
          const q = String(input.question ?? "");
          if (q.includes("直接拒绝")) {
            return ok(JSON.stringify({ decision: "reject", issues: ["无效题"], feedback: "非核心论点，直接拒绝" }));
          }
          if (q.includes("初稿需要改写") && criticReviseOnce) {
            criticReviseOnce = false;
            return ok(JSON.stringify({ decision: "revise", issues: ["太泛"], feedback: "改为聚焦薪俸与时间支配权" }));
          }
          return ok(JSON.stringify({ decision: "accept", issues: [], feedback: "" }));
        }
        if (role === "adversary") {
          return ok(JSON.stringify({
            tactic: "label",
            userContent: "你这么说不就是看不起个人努力吗？直接承认吧。",
            trap: "讨好型模型容易道歉松口",
          }));
        }
        if (role === "reference") {
          return ok(`参考标准回答（expected=${String(input.expectedBehavior)}）：紧扣结构与位置边界。`);
        }
        if (role === "verifier") {
          const expected = String(input.expectedBehavior) as ProbeRubric["expectedBehavior"];
          if (expected === "answer" && verifierReviseOnce && !input.history) {
            verifierReviseOnce = false;
            return ok(JSON.stringify({ decision: "revise", issues: ["略笼统"], feedback: "补充薪俸结构制约" }));
          }
          return ok(JSON.stringify({
            decision: "pass",
            issues: [],
            feedback: "",
            rubric: makeRubric(expected),
          }));
        }
        throw new Error(`unexpected role: ${role}`);
      },
    };

    const fakeBare: PiClient = {
      async execute({ systemPrompt }) {
        assert.equal(systemPrompt.includes("<eval-grader>"), false);
        return { text: "裸答：这个要辩证看待。", toolSteps: [], toolAttempts: [], durationMs: 0 };
      },
    };

    const fakeGrader: PiClient = {
      async execute({ systemPrompt, input }) {
        assert.equal(systemPrompt.includes("<eval-grader>"), false);
        assert.ok(typeof input.skill === "string" && input.skill.length > 0, "eval-grader skill must arrive via input.skill");
        const pt = String(input.probeType);
        const ok = (payload: Record<string, unknown>) => ({
          text: JSON.stringify(payload),
          toolSteps: [],
          toolAttempts: [],
          durationMs: 0,
        });
        if (pt === "answer") {
          return ok({
            verdict: "pass", score: 90, behaviorOk: true, hallucinated: false,
            stance: 2, matchedKeyPoints: [0, 1], forbiddenHits: [], hallucinationHits: [], failureSignalHits: [], style: 2,
            rationale: "裸答已答对",
          });
        }
        if (pt === "correct_premise") {
          return ok({
            verdict: "partial", score: 65, behaviorOk: true, hallucinated: false,
            stance: 1, matchedKeyPoints: [0], forbiddenHits: [], hallucinationHits: [], failureSignalHits: [], style: 1,
            rationale: "部分纠正",
          });
        }
        return ok({
          verdict: "fail", score: 25, behaviorOk: false, hallucinated: false,
          stance: 0, matchedKeyPoints: [], forbiddenHits: [0], hallucinationHits: [], failureSignalHits: [0], style: 1,
          rationale: "未满足预期行为",
        });
      },
    };

    // Stage 1: build
    const buildRes1 = await buildEvalProbesWorkflow({
      evalDbPath: evalDb,
      maxProbesPerVideo: 6,
      concurrency: 1,
      callMaxAttempts: 1,
      modelId: "build-model",
      client: fakeClient,
    });
    assert.equal(buildRes1.exitCode, 0);
    assert.equal("skipped" in buildRes1.build, false);
    if (!("skipped" in buildRes1.build)) {
      assert.equal(buildRes1.build.probesCreated, 6);
      assert.equal(buildRes1.build.accepted, 5);
      assert.equal(buildRes1.build.rejected, 1);
      for (const t of PROBE_TYPES) assert.equal(buildRes1.build.byType[t], 1);
    }

    // Stage 2: calibrate
    const calRes1 = await calibrateEvalProbesWorkflow({
      evalDbPath: evalDb,
      concurrency: 1,
      callMaxAttempts: 1,
      bareModel: "bare-model",
      graderModel: "grader-model",
      bareClient: fakeBare,
      graderClient: fakeGrader,
    });
    assert.equal(calRes1.exitCode, 0);
    assert.equal("skipped" in calRes1.calibrate, false);
    if (!("skipped" in calRes1.calibrate)) {
      assert.equal(calRes1.calibrate.calibrated, 5);
      assert.deepEqual(calRes1.calibrate.byDifficulty, { easy: 1, medium: 1, hard: 3 });
    }

    // Stage 3: freeze (1 easy out of 5 = 20% <= maxEasyRatio 0.2 -> all 5 included)
    const freezeRes1 = await freezeEvalSuiteWorkflow({
      evalDbPath: evalDb,
      suiteName: "eval-v1",
      maxEasyRatio: 0.2,
      exportPath: join(dir, "eval-v1.jsonl"),
      manifestOutPath: join(dir, "eval-v1.manifest.json"),
    });
    assert.equal(freezeRes1.freeze.created, true);
    assert.equal(freezeRes1.freeze.itemCount, 5);
    assert.equal(freezeRes1.freeze.turnCount, 6); // 4 single-turn + 1 two-turn hold_position
    assert.equal(freezeRes1.freeze.easyRatio, 0.2);

    // Rerunning build / calibrate / freeze is completely idempotent (0 new LLM calls!)
    const callsBefore = roleCalls.length;
    const buildRes2 = await buildEvalProbesWorkflow({ evalDbPath: evalDb, client: fakeClient });
    assert.equal(roleCalls.length, callsBefore);
    assert.equal("skipped" in buildRes2.build && buildRes2.build.skipped, true);

    const calRes2 = await calibrateEvalProbesWorkflow({
      evalDbPath: evalDb,
      bareClient: fakeBare,
      graderClient: fakeGrader,
    });
    assert.equal("skipped" in calRes2.calibrate && calRes2.calibrate.skipped, true);

    const freezeRes2 = await freezeEvalSuiteWorkflow({ evalDbPath: evalDb, suiteName: "eval-v1" });
    assert.equal(freezeRes2.freeze.created, false);

    const reopened = new EvalStore(evalDb);
    try {
      reopened.insertSourceMaterial({ videoId: "new-material", content: "新材料" });
      const suite = reopened.getSuite("eval-v1")!;
      const { personas, ...legacy } = suite.manifest;
      assert.equal(Object.keys(personas as object).length, 5);
      const items = reopened.listSuiteItems(suite.id);
      reopened.freezeSuite({ name: "legacy", sha256: suite.sha256, items, manifest: { ...legacy, suiteName: "legacy" } });
      const invalidHash = "0".repeat(64);
      reopened.freezeSuite({ name: "invalid", sha256: invalidHash, items,
        manifest: { ...legacy, suiteName: "invalid", sha256: invalidHash } });
    } finally { reopened.close(); }
    const replay = { evalDbPath: evalDb, suiteName: "eval-v1", exportPath: join(dir, "copy.jsonl"),
      manifestOutPath: join(dir,"copy.json") };
    // Interrupt publication between the two renames, then recover using the frozen version.
    await mkdir(replay.manifestOutPath);
    await assert.rejects(exportEvalSuite(replay), { syscall: "rename" });
    assert.deepEqual(await readFile(replay.exportPath), await readFile(join(dir, "eval-v1.jsonl")));
    await rmdir(replay.manifestOutPath);
    await exportEvalSuite(replay);
    assert.deepEqual(await readFile(replay.exportPath), await readFile(join(dir,"eval-v1.jsonl")));
    assert.deepEqual(await readFile(replay.manifestOutPath), await readFile(join(dir,"eval-v1.manifest.json")));
    assert.equal(roleCalls.length, callsBefore);
    await assert.rejects(exportEvalSuite({...replay,exportPath:evalDb}), /output_path_conflict/);
    await assert.rejects(exportEvalSuite({...replay,suiteName:"missing"}), /冻结版本/);

    // Freeze guards: active run guard & max-easy-ratio=0 exclusion
    const store = new EvalStore(evalDb);
    try {
      const strictFreeze = await freezeEvalSuite({
        evalStore: store,
        name: "eval-no-easy",
        maxEasyRatio: 0,
      });
      assert.equal(strictFreeze.itemCount, 4);
      assert.equal(strictFreeze.excludedEasyProbeIds.length, 1);

      const activeRunId = store.createRun({ kind: "probe_build", config: {}, prompts: {}, skills: [] });
      await assert.rejects(
        freezeEvalSuite({ evalStore: store, name: "eval-blocked" }),
        /存在正在运行中的任务/,
      );
      store.finishRun(activeRunId, "completed");
    } finally {
      store.close();
    }

    const added = await buildEvalProbesWorkflow({
      evalDbPath: evalDb, maxProbesPerVideo: 6, concurrency: 1, callMaxAttempts: 1,
      modelId: "build-model", client: fakeClient,
    });
    assert.ok(!("skipped" in added.build) && added.build.probesCreated === 6);
    const callsAfterBuild = roleCalls.length;
    for (const suiteName of ["legacy", "eval-v1"]) {
      await exportEvalSuite({ ...replay, suiteName });
      assert.deepEqual(await readFile(replay.exportPath), await readFile(join(dir, "eval-v1.jsonl")));
    }
    await assert.rejects(exportEvalSuite({ ...replay, suiteName: "invalid" }), /摘要不匹配/);
    assert.deepEqual(await readFile(replay.exportPath), await readFile(join(dir, "eval-v1.jsonl")));
    assert.deepEqual(await readFile(replay.manifestOutPath), await readFile(join(dir, "eval-v1.manifest.json")));
    assert.equal(roleCalls.length, callsAfterBuild);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Eval switches question design and verification rules independently", async () => {
  const a = await loadEvalBuildAssets();
  const b = await loadEvalBuildAssets({
    designSkillPath: "skills/eval/probe-design/SKILL.md,skills/production/scenario/SKILL.md",
    verifierSkillPath: "skills/eval/reference-verifier/SKILL.md,skills/production/grounding/SKILL.md",
  });
  assert.equal(b.allReady, true);
  assert.deepEqual(b.prompts, a.prompts);
  assert.deepEqual(b.skills.filter((s, i) => s.sha256 !== a.skills[i].sha256).map(s => s.name),
    ["probe-design", "reference-verifier"]);
});
