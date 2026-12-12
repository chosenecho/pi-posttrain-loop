import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { CPT_SCHEMA_VERSION, seedWeimingziCptDb } from "../scripts/weimingzi/seed-cpt-db.js";
import { seedWeimingziEvalDb } from "../scripts/weimingzi/seed-eval-db.js";
import { EvalStore } from "../src/eval/store/index.js";
import {
  WeimingziCorpusStore,
  cleanWeimingziCorpusWorkflow,
  clusterAndDedupDocs,
  type PolishedSourceDoc,
} from "../src/ingest/index.js";
import { sha256Hex } from "../src/shared/utils.js";

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function createSampleCorpusDb(dir: string): Promise<string> {
  const corpusDb = join(dir, "weimingzi-corpus.sqlite");
  const lectureSingle =
    "今天系统梳理马克思《资本论》商品拜物教章节，分析价值形式从简单价值形式到货币形式的逻辑必然性。".repeat(4);
  const part1 =
    "第一讲介绍康德先验感性论中的空间与时间作为先天直观形式，解释为何几何学和算术能够成立。".repeat(12);
  const part2 =
    "第二讲进入先验分析论的范畴表与先验统觉的综合统一，说明客观有效性如何建立在主体综合活动之上。".repeat(12);
  const noticeBody =
    "这是一条说明频道来信规则与联系方式的公告，请大家按照格式发送邮件并注明问题分类方便整理回复。".repeat(4);

  const mergedMultiP = `# 【经典译读】康德导读\n\n## P01 先验感性论\n\n${part1}\n\n## P02 先验分析论\n\n${part2}\n`;

  const seedDocs: PolishedSourceDoc[] = [
    {
      id: 1,
      sourceGroup: "bili_23191782",
      videoId: "BV1seed00001",
      videoKey: "BV1seed00001",
      uploadDate: "2024-01-01",
      title: "【主义主义】商品拜物教",
      sourceUrl: null,
      durationSec: 600,
      partCount: 1,
      polishedMdPath: "data/polished/bili_23191782/1.md",
      status: "completed",
      outputChars: lectureSingle.length,
      outputBytes: Buffer.byteLength(lectureSingle, "utf8"),
      outputSha256: sha256Hex(lectureSingle),
      auditHigh: 0,
      revisionFailed: 0,
      content: `# 【主义主义】商品拜物教\n\n${lectureSingle}\n`,
      contentSha256: sha256Hex(`# 【主义主义】商品拜物教\n\n${lectureSingle}\n`),
    },
    {
      id: 2,
      sourceGroup: "bili_23191782",
      videoId: "BV1seed00002",
      videoKey: "BV1seed00002",
      uploadDate: "2024-01-02",
      title: "【经典译读】康德导读",
      sourceUrl: null,
      durationSec: null,
      partCount: 2,
      polishedMdPath: "data/polished/bili_23191782/2.md",
      status: "completed",
      outputChars: mergedMultiP.length,
      outputBytes: Buffer.byteLength(mergedMultiP, "utf8"),
      outputSha256: sha256Hex(mergedMultiP),
      auditHigh: 0,
      revisionFailed: 0,
      content: mergedMultiP,
      contentSha256: sha256Hex(mergedMultiP),
    },
    {
      id: 3,
      sourceGroup: "bili_23191782",
      videoId: "BV1seed00003",
      videoKey: "BV1seed00003",
      uploadDate: "2024-01-03",
      title: "【公告】联系我的方式",
      sourceUrl: null,
      durationSec: 200,
      partCount: 1,
      polishedMdPath: "data/polished/bili_23191782/3.md",
      status: "completed",
      outputChars: noticeBody.length,
      outputBytes: Buffer.byteLength(noticeBody, "utf8"),
      outputSha256: sha256Hex(noticeBody),
      auditHigh: 0,
      revisionFailed: 0,
      content: `# 【公告】联系我的方式\n\n${noticeBody}\n`,
      contentSha256: sha256Hex(`# 【公告】联系我的方式\n\n${noticeBody}\n`),
    },
  ];

  const clustered = clusterAndDedupDocs(seedDocs, { dedup: true });
  const corpusStore = new WeimingziCorpusStore(corpusDb);
  try {
    corpusStore.saveIngestBatch({
      sourceRepo: "chosenecho/weimingzi_archive",
      sourceTag: "polished-base-test-r4",
      sourceDir: dir,
      dedupEnabled: true,
      totalClusters: clustered.stats.totalClusters,
      docs: clustered.docs,
      edges: clustered.edges,
    });
  } finally {
    corpusStore.close();
  }

  await cleanWeimingziCorpusWorkflow({ corpusDbPath: corpusDb });
  return corpusDb;
}

test("seedWeimingziEvalDb filters lectures, packs multi-P, supports dry-run, and populates EvalStore", async (t) => {
  const dir = await tempDir(t, "seed-weimingzi-eval-");
  const corpusDb = await createSampleCorpusDb(dir);
  const evalDb = join(dir, "weimingzi-eval.sqlite");

  const dry = seedWeimingziEvalDb({
    corpusDbPath: corpusDb,
    evalDbPath: evalDb,
    maxChars: 1_000,
    dryRun: true,
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.sourceDocs, 2);
  assert.equal(dry.totalMaterials, 3);
  assert.equal(dry.insertedMaterials, 0);
  assert.equal(existsSync(evalDb), false);

  const formal = seedWeimingziEvalDb({
    corpusDbPath: corpusDb,
    evalDbPath: evalDb,
    maxChars: 1_000,
  });
  assert.equal(formal.totalMaterials, 3);
  assert.equal(formal.insertedMaterials, 3);
  assert.equal(existsSync(evalDb), true);

  const evalStore = new EvalStore(evalDb, { readOnly: true });
  try {
    const sources = evalStore.listSourceMaterials();
    assert.equal(sources.length, 3);
    assert.deepEqual(
      sources.map((s) => ({ videoId: s.videoId, videoKey: s.videoKey, partCount: s.partCount })),
      [
        { videoId: "BV1seed00001", videoKey: "BV1seed00001", partCount: 1 },
        { videoId: "BV1seed00002/P01", videoKey: "BV1seed00002", partCount: 1 },
        { videoId: "BV1seed00002/P02", videoKey: "BV1seed00002", partCount: 1 },
      ],
    );
    const summary = evalStore.getSummary();
    assert.equal(summary.sourceMaterials, 3);
    assert.equal(summary.sourceVideos, 2);
  } finally {
    evalStore.close();
  }
});

test("seedWeimingziCptDb filters lectures, packs multi-P, supports dry-run, and creates a valid CPT SQLite DB", async (t) => {
  const dir = await tempDir(t, "seed-weimingzi-cpt-");
  const corpusDb = await createSampleCorpusDb(dir);
  const cptDb = join(dir, "weimingzi-cpt.sqlite");

  const dry = seedWeimingziCptDb({
    corpusDbPath: corpusDb,
    cptDbPath: cptDb,
    maxChars: 1_000,
    dryRun: true,
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.sourceDocs, 2);
  assert.equal(dry.totalMaterials, 3);
  assert.equal(dry.insertedMaterials, 0);
  assert.ok(dry.totalChars > 0);
  assert.equal(existsSync(cptDb), false);

  const formal = seedWeimingziCptDb({
    corpusDbPath: corpusDb,
    cptDbPath: cptDb,
    maxChars: 1_000,
  });
  assert.equal(formal.totalMaterials, 3);
  assert.equal(formal.insertedMaterials, 3);
  assert.equal(existsSync(cptDb), true);

  const db = new DatabaseSync(cptDb, { readOnly: true });
  try {
    const version = db.prepare("SELECT value FROM cpt_meta WHERE key = 'schema_version'").get() as {
      value: string;
    };
    assert.equal(version.value, CPT_SCHEMA_VERSION);

    const rows = db
      .prepare(
        "SELECT video_id, video_key, cluster_id, source_group, title, upload_date, part_count, char_count, length(content) AS actual_len FROM materials ORDER BY id ASC",
      )
      .all() as Array<{
      video_id: string;
      video_key: string;
      cluster_id: string;
      source_group: string;
      title: string;
      upload_date: string | null;
      part_count: number;
      char_count: number;
      actual_len: number;
    }>;

    assert.equal(rows.length, 3);
    assert.deepEqual(
      rows.map((r) => r.video_id),
      ["BV1seed00001", "BV1seed00002/P01", "BV1seed00002/P02"],
    );
    assert.equal(rows[1]!.video_key, "BV1seed00002");
    assert.equal(rows[2]!.video_key, "BV1seed00002");
    assert.equal(rows[1]!.cluster_id, rows[2]!.cluster_id);
    assert.equal(rows[0]!.upload_date, "2024-01-01");
    assert.equal(rows[0]!.char_count, rows[0]!.actual_len);
  } finally {
    db.close();
  }
});
