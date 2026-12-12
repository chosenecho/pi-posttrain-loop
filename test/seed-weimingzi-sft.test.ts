import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  seedWeimingziSftDb,
  splitWeimingziMultiP,
} from "../scripts/weimingzi/seed-sft-db.js";
import {
  WeimingziCorpusStore,
  cleanWeimingziCorpusWorkflow,
  clusterAndDedupDocs,
  type PolishedSourceDoc,
} from "../src/ingest/index.js";
import { extractVideoKey, sha256Hex } from "../src/shared/utils.js";
import { DataMakerStore } from "../src/sft/store/index.js";

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("splitWeimingziMultiP packs along ## Pxx up to maxChars, drops placeholder parts, and preserves extractVideoKey", () => {
  const bodyA = "第一分P讲解康德先天综合判断的认识论基础，系统分析感性直观形式与知性范畴的先验演绎过程。".repeat(8);
  const bodyB = "第二分P剖析黑格尔逻辑学中存在、无与生成的辩证过渡，以及定在和某物他物的内在否定性。".repeat(8);
  const bodyC = "第三分P深入齐泽克与拉康精神分析中的主体化、大他者、原初能指与幻想公式的结构张力。".repeat(25);

  // 1. Short multi-P with an embedded polisher placeholder -> stays whole under original videoId, placeholder stripped
  const shortWithPlaceholder = splitWeimingziMultiP(
    {
      videoId: "BV1CP4y1s7BM",
      title: "加倍的德国观念论",
      partCount: 2,
      sourcePath: "data/polished/bili_23191782/short.md",
      content: `# 加倍的德国观念论\n\n## P01 主讲\n\n${bodyA}\n\n## P02 补录\n\n（本片段为无实义语气填充词，已清理，无有效内容。）\n`,
    },
    20_000,
  );
  assert.equal(shortWithPlaceholder.keptWhole, true);
  assert.equal(shortWithPlaceholder.skippedPlaceholderParts, 1);
  assert.equal(shortWithPlaceholder.materials.length, 1);
  assert.equal(shortWithPlaceholder.materials[0]!.videoId, "BV1CP4y1s7BM");
  assert.equal(shortWithPlaceholder.materials[0]!.content.includes("本片段为无实义"), false);
  assert.ok(shortWithPlaceholder.materials[0]!.content.includes("## P01 主讲"));

  // 2. Long multi-P (> maxChars=1000) -> P01+P02 packed together, oversized P03 stands alone
  const packed = splitWeimingziMultiP(
    {
      videoId: "BV18L4y1E7qs",
      title: "谢林先验观念论体系",
      partCount: 4,
      sourcePath: "data/polished/bili_23191782/long.md",
      content: [
        "# 谢林先验观念论体系",
        "",
        "## P01 导论",
        "",
        bodyA,
        "",
        "## P02 空噪声",
        "",
        "（本片段无实质内容，已清理。）",
        "",
        "## P03 原则",
        "",
        bodyB,
        "",
        "## P04 深挖",
        "",
        bodyC,
        "",
      ].join("\n"),
    },
    1_000,
  );

  assert.equal(packed.keptWhole, false);
  assert.equal(packed.skippedPlaceholderParts, 1);
  assert.equal(packed.materials.length, 2);
  assert.equal(packed.materials[0]!.videoId, "BV18L4y1E7qs/P01-P03");
  assert.equal(packed.materials[1]!.videoId, "BV18L4y1E7qs/P04");
  assert.equal(extractVideoKey(packed.materials[0]!.videoId), "BV18L4y1E7qs");
  assert.equal(extractVideoKey(packed.materials[1]!.videoId), "BV18L4y1E7qs");
  assert.ok(packed.materials[0]!.content.startsWith("# 谢林先验观念论体系\n\n## P01 导论"));
  assert.ok(packed.materials[1]!.content.startsWith("# 谢林先验观念论体系\n\n## P04 深挖"));
  assert.equal(packed.materials[0]!.sourcePath, "data/polished/bili_23191782/long.md#P01-P03");
  assert.equal(packed.materials[1]!.sourcePath, "data/polished/bili_23191782/long.md#P04");
});

test("seedWeimingziSftDb filters usable lectures, supports dry-run, and creates a valid SFT SQLite DB", async (t) => {
  const dir = await tempDir(t, "seed-weimingzi-sft-");
  const corpusDb = join(dir, "weimingzi-corpus.sqlite");
  const sftDb = join(dir, "weimingzi-sft-cot.sqlite");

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
    {
      id: 4,
      sourceGroup: "bili_23191782",
      videoId: "BV1seed00004",
      videoKey: "BV1seed00004",
      uploadDate: "2024-01-04",
      title: "【翻唱】沧海一声笑",
      sourceUrl: null,
      durationSec: 240,
      partCount: 1,
      polishedMdPath: "data/polished/bili_23191782/4.md",
      status: "completed",
      outputChars: 60,
      outputBytes: 120,
      outputSha256: sha256Hex("cover"),
      auditHigh: 0,
      revisionFailed: 0,
      content: "# 【翻唱】沧海一声笑\n\n沧海一声笑，滔滔两岸潮。浮沉随浪，只记今朝。苍天笑，纷纷世上潮。\n",
      contentSha256: sha256Hex("# 【翻唱】沧海一声笑\n\n沧海一声笑，滔滔两岸潮。浮沉随浪，只记今朝。苍天笑，纷纷世上潮。\n"),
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

  // Rejects uncleaned corpus DB
  assert.throws(
    () => seedWeimingziSftDb({ corpusDbPath: corpusDb, sftDbPath: sftDb }),
    /尚未完成清洗标注/,
  );

  await cleanWeimingziCorpusWorkflow({ corpusDbPath: corpusDb });

  // Dry-run does not create SFT DB
  const dry = seedWeimingziSftDb({
    corpusDbPath: corpusDb,
    sftDbPath: sftDb,
    maxChars: 1_000,
    dryRun: true,
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.sourceDocs, 2); // lecture only (excludes notice & music)
  assert.equal(dry.singlePDocs, 1);
  assert.equal(dry.multiPDocs, 1);
  assert.equal(dry.multiPSplitDocs, 1);
  assert.equal(dry.totalMaterials, 3); // 1 single-P + 2 split parts
  assert.equal(existsSync(sftDb), false);

  // Formal run creates SFT DB with 3 clean materials
  const formal = seedWeimingziSftDb({
    corpusDbPath: corpusDb,
    sftDbPath: sftDb,
    maxChars: 1_000,
  });
  assert.equal(formal.totalMaterials, 3);
  assert.equal(existsSync(sftDb), true);

  const sftStore = new DataMakerStore(sftDb, { readOnly: true });
  try {
    const mats = sftStore.listMaterials();
    assert.equal(mats.length, 3);
    assert.deepEqual(
      mats.map((m) => m.video_id),
      ["BV1seed00001", "BV1seed00002/P01", "BV1seed00002/P02"],
    );
  } finally {
    sftStore.close();
  }
});
