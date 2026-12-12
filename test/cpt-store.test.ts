import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { CPT_SCHEMA_VERSION, CptStore } from "../src/cpt/index.js";
import { sha256Hex } from "../src/shared/utils.js";

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("CptStore initializes v2 schema, enforces judge/immutability invariants, and reports summary", async (t) => {
  const dir = await tempDir(t, "cpt-store-");
  const dbPath = join(dir, "weimingzi-cpt.sqlite");

  const store = new CptStore(dbPath);
  let m1Id = 0;
  let m2Id = 0;
  let rwEssayId = 0;
  let synId = 0;
  try {
    assert.equal(store.getSchemaVersion(), CPT_SCHEMA_VERSION);
    assert.equal(store.checkIntegrity().ok, true);

    const firstInsert = store.insertMaterials([
      {
        videoId: "BV1cpt000001",
        videoKey: "BV1cpt000001",
        clusterId: "c_cpt_001",
        sourceGroup: "bili_23191782",
        title: "【主义主义】唯物主义导论",
        uploadDate: "2024-01-10",
        partCount: 1,
        content: "# 【主义主义】唯物主义导论\n\n这是第一篇系统梳理实践唯物主义核心框架的讲稿正文。",
        sourcePath: "data/polished/1.md",
      },
      {
        videoId: "BV1cpt000002",
        videoKey: "BV1cpt000002",
        clusterId: "c_cpt_002",
        sourceGroup: "bili_23191782",
        title: "【主义主义】辩证法与矛盾展开",
        uploadDate: "2024-01-11",
        partCount: 1,
        content: "# 【主义主义】辩证法与矛盾展开\n\n这是第二篇辨析辩证法与庸俗折中主义的讲稿正文。",
        sourcePath: "data/polished/2.md",
      },
    ]);
    assert.deepEqual(firstInsert, { inserted: 2, skipped: 0 });

    // Idempotent re-insert skips exact duplicates
    const secondInsert = store.insertMaterials([
      {
        videoId: "BV1cpt000001",
        videoKey: "BV1cpt000001",
        clusterId: "c_cpt_001",
        sourceGroup: "bili_23191782",
        title: "【主义主义】唯物主义导论",
        uploadDate: "2024-01-10",
        partCount: 1,
        content: "# 【主义主义】唯物主义导论\n\n这是第一篇系统梳理实践唯物主义核心框架的讲稿正文。",
        sourcePath: "data/polished/1.md",
      },
    ]);
    assert.deepEqual(secondInsert, { inserted: 0, skipped: 1 });

    const allMaterials = store.listMaterials();
    assert.equal(allMaterials.length, 2);
    m1Id = allMaterials[0]!.id;
    m2Id = allMaterials[1]!.id;

    // Tiering workflow
    const tierRunId = store.createRun({ kind: "tier", config: { model: "test-model" } });
    const tierCallId = store.startModelCall({
      runId: tierRunId,
      role: "tier",
      materialId: m1Id,
      inputRefs: { videoId: "BV1cpt000001" },
    });
    store.finishModelCall(tierCallId, "completed", '{"tier":"A"}');
    store.upsertMaterialTier({
      materialId: m1Id,
      runId: tierRunId,
      tier: "A",
      series: "主义主义",
      topics: ["实践唯物主义", "辩证法"],
      reason: "系统性核心理论长讲",
    });
    store.finishRun(tierRunId, "completed");

    assert.equal(store.listMaterials({ untieredOnly: true }).length, 1);
    assert.equal(store.listMaterials({ tiers: ["A"] }).length, 1);

    // Rewrites workflow: v0_source can pass without judge, LLM views cannot
    const rwRunId = store.createRun({ kind: "rewrite" });
    store.createRewrite({
      materialId: m1Id,
      runId: rwRunId,
      view: "v0_source",
      status: "pass",
      content: "标题：【主义主义】唯物主义导论\n正文：\n精校原文内容。",
      ruleChecks: { clean: true },
    });

    assert.throws(
      () =>
        store.createRewrite({
          materialId: m1Id,
          runId: rwRunId,
          view: "v1_essay",
          status: "pass",
          content: "未经裁判通过的书面精炼稿不应直接标记 pass。",
        }),
      /CHECK constraint failed/,
    );

    rwEssayId = store.createRewrite({
      materialId: m1Id,
      runId: rwRunId,
      view: "v1_essay",
      status: "draft",
      content: "书面精炼稿：实践唯物主义强调改造世界而非静态旁观。",
    });
    assert.throws(
      () =>
        store.recordRewriteJudge({
          rewriteId: rwEssayId,
          verdict: "pass",
          issues: ["不能带 issue 通过"],
          feedback: "bad",
        }),
      /CHECK constraint failed/,
    );
    store.recordRewriteJudge({
      rewriteId: rwEssayId,
      verdict: "pass",
      issues: [],
      feedback: "忠实且信息密度高",
    });
    store.finishRun(rwRunId, "completed");

    // Cross-document synthesis with FK provenance
    const synRunId = store.createRun({ kind: "synthesize" });
    assert.throws(
      () =>
        store.createSynthesis({
          runId: synRunId,
          topicKey: "dialectics",
          topicTitle: "实践唯物主义与辩证法",
          sourceMaterialIds: [],
          content: "空来源应被拒绝",
        }),
      /sourceMaterialIds 不能为空/,
    );
    synId = store.createSynthesis({
      runId: synRunId,
      topicKey: "dialectics",
      topicTitle: "实践唯物主义与辩证法",
      sourceMaterialIds: [m1Id, m2Id],
      content: "跨篇综述正文：结合两篇讲稿串联实践唯物主义与辩证法的关系。",
    });
    store.recordSynthesisJudge({
      synthesisId: synId,
      verdict: "pass",
      issues: [],
      feedback: "跨篇串联准确",
    });
    store.finishRun(synRunId, "completed");

    // Export audit record
    store.recordExportRun({
      exportKind: "domain",
      outputPath: "output/cpt/weimingzi-domain.jsonl",
      outputSha256: sha256Hex("sample-jsonl"),
      recordCount: 3,
      totalChars: 120,
      estTokens: 85,
      filterPolicy: { excludeClusters: [] },
      stats: { v0_source: 1, v1_essay: 1, v3_synthesis: 1 },
    });

    assert.equal(store.checkIntegrity().ok, true);
  } finally {
    store.close();
  }

  // Verify immutability triggers directly via SQLite
  const raw = new DatabaseSync(dbPath);
  try {
    raw.exec("PRAGMA foreign_keys = ON;");
    assert.throws(
      () => raw.prepare("UPDATE materials SET title = 'tampered' WHERE id = ?").run(m1Id),
      /cannot modify material referenced by CPT artifacts/,
    );
    assert.throws(
      () => raw.prepare("DELETE FROM rewrites WHERE id = ?").run(rwEssayId),
      /passed CPT rewrite cannot be deleted/,
    );
    assert.throws(
      () => raw.prepare("UPDATE syntheses SET content = 'tampered' WHERE id = ?").run(synId),
      /passed CPT synthesis is immutable/,
    );
    assert.throws(
      () => raw.prepare("DELETE FROM export_runs").run(),
      /CPT export_runs audit records cannot be deleted/,
    );
  } finally {
    raw.close();
  }

  // Verify read-only summary
  const ro = new CptStore(dbPath, { readOnly: true });
  try {
    const summary = ro.getSummary();
    assert.equal(summary.schemaVersion, CPT_SCHEMA_VERSION);
    assert.equal(summary.totalMaterials, 2);
    assert.equal(summary.totalVideos, 2);
    assert.equal(summary.totalClusters, 2);
    assert.equal(summary.tieredMaterials, 1);
    assert.equal(summary.untieredMaterials, 1);
    assert.equal(summary.byTier.A, 1);
    assert.equal(summary.rewritesByView.v0_source.passed, 1);
    assert.equal(summary.rewritesByView.v1_essay.passed, 1);
    assert.equal(summary.syntheses.passed, 1);
    assert.equal(summary.exportRuns, 1);
  } finally {
    ro.close();
  }
});
