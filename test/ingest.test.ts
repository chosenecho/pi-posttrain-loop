import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { runCli } from "../src/cli/index.js";
import {
  WeimingziCorpusStore,
  classifyCorpusDocument,
  cleanWeimingziCorpusWorkflow,
  clusterAndDedupDocs,
  extractTarGzSafe,
  fetchWeimingziRelease,
  getWeimingziCorpusStatusWorkflow,
  normalizeCorpusText,
  planWeimingziIngestWorkflow,
  readPolishedSourceDocs,
  runWeimingziIngestWorkflow,
  sha256Buffer,
  type FetchLike,
  type PolishedSourceDoc,
} from "../src/ingest/index.js";
import { extractVideoKey, sha256Hex } from "../src/shared/utils.js";

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function writeTarHeader(name: string, size: number, typeflag = "0"): Buffer {
  const header = Buffer.alloc(512, 0);
  Buffer.from(name, "utf8").subarray(0, 100).copy(header, 0);
  Buffer.from("0000644\0", "ascii").copy(header, 100);
  Buffer.from("0000000\0", "ascii").copy(header, 108);
  Buffer.from("0000000\0", "ascii").copy(header, 116);
  Buffer.from(size.toString(8).padStart(11, "0") + "\0", "ascii").copy(header, 124);
  Buffer.from("00000000000\0", "ascii").copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = typeflag.charCodeAt(0);
  Buffer.from("ustar\0", "ascii").copy(header, 257);
  Buffer.from("00", "ascii").copy(header, 263);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i]!;
  Buffer.from(sum.toString(8).padStart(6, "0") + "\0 ", "ascii").copy(header, 148);
  return header;
}

function padTarBlock(buf: Buffer): Buffer {
  const rem = buf.length % 512;
  if (rem === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(512 - rem, 0)]);
}

function buildPaxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body, "utf8") + 1;
  while (String(len).length + Buffer.byteLength(body, "utf8") !== len) {
    len = String(len).length + Buffer.byteLength(body, "utf8");
  }
  return Buffer.from(`${len}${body}`, "utf8");
}

function createTarGz(entries: Array<{ path: string; data: Buffer; typeflag?: string; usePax?: boolean }>): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const typeflag = entry.typeflag ?? "0";
    const needPax = entry.usePax || Buffer.byteLength(entry.path, "utf8") > 99;
    if (needPax) {
      const paxPayload = buildPaxRecord("path", entry.path);
      chunks.push(writeTarHeader("PaxHeader/entry", paxPayload.length, "x"));
      chunks.push(padTarBlock(paxPayload));
    }
    const shortName = needPax ? "pax_entry" : entry.path;
    chunks.push(writeTarHeader(shortName, typeflag === "0" ? entry.data.length : 0, typeflag));
    if (typeflag === "0" && entry.data.length > 0) {
      chunks.push(padTarBlock(entry.data));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

function makePolishedDbBuffer(
  dir: string,
  docs: Array<{
    id: number;
    sourceGroup: string;
    videoId: string;
    title: string;
    mdPath: string;
    status: string;
    bytes: Buffer;
    auditHigh?: number;
  }>,
): Promise<Buffer> {
  const dbPath = join(dir, "fixture-polished.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE polished_documents (
        id INTEGER PRIMARY KEY,
        source_group TEXT NOT NULL,
        video_id TEXT NOT NULL,
        upload_date TEXT,
        title TEXT NOT NULL,
        source_url TEXT,
        duration_sec REAL,
        source_txt_path TEXT,
        polished_md_path TEXT NOT NULL,
        flow_id TEXT NOT NULL,
        status TEXT NOT NULL,
        model_id TEXT,
        input_chars INTEGER NOT NULL,
        output_chars INTEGER NOT NULL,
        output_bytes INTEGER NOT NULL,
        output_sha256 TEXT NOT NULL,
        total_chunks INTEGER NOT NULL,
        completed_chunks INTEGER NOT NULL,
        audit_status TEXT,
        audit_findings INTEGER NOT NULL,
        audit_high INTEGER NOT NULL,
        audit_medium INTEGER NOT NULL,
        audit_low INTEGER NOT NULL,
        revision_status TEXT,
        revision_applied INTEGER NOT NULL,
        revision_skipped INTEGER NOT NULL,
        revision_failed INTEGER NOT NULL,
        updated_at TEXT,
        UNIQUE(source_group, video_id)
      );
    `);
    const ins = db.prepare(`
      INSERT INTO polished_documents (
        id, source_group, video_id, upload_date, title, source_url, duration_sec,
        source_txt_path, polished_md_path, flow_id, status, model_id,
        input_chars, output_chars, output_bytes, output_sha256,
        total_chunks, completed_chunks, audit_status, audit_findings,
        audit_high, audit_medium, audit_low, revision_status,
        revision_applied, revision_skipped, revision_failed, updated_at
      ) VALUES (?, ?, ?, '2024-01-01', ?, NULL, 100.0, NULL, ?, 'asr-polish', ?, 'test', ?, ?, ?, ?, 1, 1, 'completed', 0, ?, 0, 0, 'completed', 0, 0, 0, '2026-01-01T00:00:00Z')
    `);
    for (const d of docs) {
      const text = d.bytes.toString("utf8");
      ins.run(
        d.id,
        d.sourceGroup,
        d.videoId,
        d.title,
        d.mdPath,
        d.status,
        text.length,
        text.length,
        d.bytes.length,
        sha256Buffer(d.bytes),
        d.auditHigh ?? 0,
      );
    }
  } finally {
    db.close();
  }
  return readFile(dbPath);
}

function makeDoc(overrides: Partial<PolishedSourceDoc> & { id: number; videoId: string; content: string }): PolishedSourceDoc {
  const content = overrides.content;
  const videoKey = overrides.videoKey ?? extractVideoKey(overrides.videoId);
  return {
    id: overrides.id,
    sourceGroup: overrides.sourceGroup ?? "bili_23191782",
    videoId: overrides.videoId,
    videoKey,
    uploadDate: overrides.uploadDate ?? "2024-01-01",
    title: overrides.title ?? overrides.videoId,
    sourceUrl: null,
    durationSec: 120,
    polishedMdPath: overrides.polishedMdPath ?? `data/polished/bili_23191782/${overrides.videoId}.md`,
    status: overrides.status ?? "completed",
    outputChars: overrides.outputChars ?? content.length,
    outputBytes: Buffer.byteLength(content, "utf8"),
    outputSha256: sha256Buffer(Buffer.from(content, "utf8")),
    auditHigh: overrides.auditHigh ?? 0,
    revisionFailed: overrides.revisionFailed ?? 0,
    content,
    contentSha256: sha256Hex(content),
  };
}

test("extractVideoKey normalizes multi-P BV suffix (_pN and /P001) without touching YouTube IDs", () => {
  assert.equal(extractVideoKey("BV1cb411U7Gr_p1"), "BV1cb411U7Gr");
  assert.equal(extractVideoKey("BV1cb411U7Gr_P37"), "BV1cb411U7Gr");
  assert.equal(extractVideoKey("BV1cb411U7Gr/P001-P004"), "BV1cb411U7Gr");
  assert.equal(extractVideoKey("BV1gW411a7yC"), "BV1gW411a7yC");
  assert.equal(extractVideoKey("onoyF_p1234"), "onoyF_p1234");
  assert.equal(extractVideoKey("JKe-Naoz-Qg"), "JKe-Naoz-Qg");
});

test("extractTarGzSafe handles PAX UTF-8 Chinese long paths and blocks path traversal and symlinks", async (t) => {
  const dir = await tempDir(t, "ingest-tar-");
  const longChinesePath =
    "data/polished/bili_23191782/2021-01-23 - 【三节哲学课】终极形而上学：柏拉图一生最伟大的失败与历史辩证法全解 [BV1ZA411H7oy_p1].md";
  assert.ok(Buffer.byteLength(longChinesePath, "utf8") > 100);

  const okTar = createTarGz([
    { path: longChinesePath, data: Buffer.from("# 标题\n\n正文内容。\n", "utf8"), usePax: true },
  ]);
  const files = await extractTarGzSafe(okTar, dir);
  assert.deepEqual(files, [longChinesePath]);
  assert.equal(await readFile(join(dir, longChinesePath), "utf8"), "# 标题\n\n正文内容。\n");

  const traversalTar = createTarGz([{ path: "../escape.txt", data: Buffer.from("bad", "utf8") }]);
  await assert.rejects(extractTarGzSafe(traversalTar, dir), /禁止路径穿越/);

  const symlinkTar = createTarGz([{ path: "data/link.md", data: Buffer.alloc(0), typeflag: "2" }]);
  await assert.rejects(extractTarGzSafe(symlinkTar, dir), /不允许包含链接条目/);
});

test("clusterAndDedupDocs enforces multi-P grouping, exact/near dedup, and full-livestream over clip priority", () => {
  const seg1 =
    "第一段深入讨论黑格尔逻辑学中的存在论与本质论结构，区分形式逻辑和辩证法在认识论里的根本分歧，强调主客体中介的历史生成过程，以及概念自身否定的动力机制，避免陷入抽象独断论与机械唯物论。";
  const seg2 =
    "第二段转向拉康精神分析中的大他者与符号界秩序，说明主体如何在语言能指链中被建构，幻想如何填补大他者的匮乏，并解释为什么临床结构区分神经症与精神病不能停留在表面症状描述上。";
  const seg3 =
    "第三段结合政治经济学批判重新审视现代社会中的劳动分工与价值形式，指出商品拜物教不是简单的心理幻觉而是客观社会关系的倒置显现，必须回到生产关系的整体结构才能拆穿伪问题。";
  const seg4 =
    "第四段讨论庄子齐物论与德国观念论之间的思想对话，分析无待与自由概念在本体论层面的异同，指出把古典文本简单简化为心灵鸡汤会彻底丢失其中的批判锋芒。";

  const seg5 =
    "第五段独立讨论斯宾诺莎伦理学中的实体、属性与样态关系，剖析决定论与自由的辩证统一，说明理性认识如何把被动激情转化为行动力量，而非退守虚无主义与宿命论。";
  const seg6 =
    "第六段分析柏拉图理想国与洞穴寓言里的认识论阶梯，阐明理念世界与感性现象之间的张力，以及城邦正义结构如何在个体灵魂与社会分工层面形成同构对应。";

  const fullLivestream = `# 直播完整录播\n\n${seg1}${seg2}${seg3}${seg4}\n`;
  const shortClip = `# 直播切片：拉康大他者\n\n${seg2}${seg3}\n`;
  const exactBili = `# B站版哲学课\n\n${seg5}\n`;
  const exactYt = `# YouTube同步版\n\n${seg5}\n`;
  const multiP1 = `# 系列课 p01\n\n${seg6}\n`;
  const multiP2 = `# 系列课 p02\n\n这里完全讲亚里士多德形而上学四因说与实践智慧，和第一讲内容完全不同。\n`;
  const shortNotice = `# 短公告\n\n今晚八点开播。\n`;

  const docs: PolishedSourceDoc[] = [
    // Warning full livestream MUST beat clean short clip!
    makeDoc({
      id: 1,
      sourceGroup: "yt_wujixuanshi",
      videoId: "CrysYbi5cbc",
      status: "completed_with_failures",
      content: fullLivestream,
    }),
    makeDoc({
      id: 2,
      sourceGroup: "bili_23191782",
      videoId: "BV1clip00001",
      status: "completed",
      content: shortClip,
    }),
    // Exact duplicate across platforms -> Bilibili completed beats YouTube
    makeDoc({
      id: 3,
      sourceGroup: "bili_23191782",
      videoId: "BV1same00001",
      status: "completed",
      content: exactBili,
    }),
    makeDoc({
      id: 4,
      sourceGroup: "yt_wujixuanshi",
      videoId: "ytSame00001",
      status: "completed",
      content: exactYt,
    }),
    // Multi-P BV -> same cluster, BOTH kept 1:1
    makeDoc({ id: 5, videoId: "BV1cb411U7Gr_p1", content: multiP1 }),
    makeDoc({ id: 6, videoId: "BV1cb411U7Gr_p2", content: multiP2 }),
    // Short doc retained 1:1 (no short-doc filtering)
    makeDoc({ id: 7, videoId: "BV1short0001", content: shortNotice }),
  ];

  const res = clusterAndDedupDocs(docs, { dedup: true });
  const byId = new Map(res.docs.map((d) => [d.doc.videoId, d]));

  // 1. Livestream vs clip: same cluster, full livestream kept, short clip dropped as contained_clip
  assert.equal(byId.get("CrysYbi5cbc")!.clusterId, byId.get("BV1clip00001")!.clusterId);
  assert.equal(byId.get("CrysYbi5cbc")!.kept, true);
  assert.equal(byId.get("BV1clip00001")!.kept, false);
  assert.equal(byId.get("BV1clip00001")!.dedupeReason, "contained_clip");
  assert.equal(byId.get("BV1clip00001")!.duplicateOfVideoId, "CrysYbi5cbc");

  // 2. Exact cross-platform duplicate: same cluster, Bilibili kept, YouTube dropped
  assert.equal(byId.get("BV1same00001")!.clusterId, byId.get("ytSame00001")!.clusterId);
  assert.equal(byId.get("BV1same00001")!.kept, true);
  assert.equal(byId.get("ytSame00001")!.kept, false);
  assert.equal(byId.get("ytSame00001")!.dedupeReason, "exact_duplicate");

  // 3. Multi-P parts: same cluster, BOTH kept 1:1
  assert.equal(byId.get("BV1cb411U7Gr_p1")!.clusterId, byId.get("BV1cb411U7Gr_p2")!.clusterId);
  assert.equal(byId.get("BV1cb411U7Gr_p1")!.kept, true);
  assert.equal(byId.get("BV1cb411U7Gr_p2")!.kept, true);

  // 4. Short doc retained verbatim
  assert.equal(byId.get("BV1short0001")!.kept, true);
  assert.equal(res.stats.keptDocs, 5);
  assert.equal(res.stats.dedupedDocs, 2);

  // 5. dedup=false keeps all 7 docs while maintaining exact same cluster boundaries
  const noDedup = clusterAndDedupDocs(docs, { dedup: false });
  assert.equal(noDedup.stats.keptDocs, 7);
  assert.equal(noDedup.stats.dedupedDocs, 0);
  assert.equal(noDedup.stats.totalClusters, res.stats.totalClusters);
});

test("end-to-end offline fetch -> plan -> run -> status into standalone neutral corpus DB", async (t) => {
  const root = await tempDir(t, "ingest-e2e-");
  const tag = "polished-base-test-r2";
  const repo = "chosenecho/weimingzi_archive";

  const makeUniqueText = (n: number) =>
    `# 测试讲稿第 ${n} 讲\n\n这是完全独立的第 ${n} 号视频文稿内容，编号 alpha_${n}_beta_${n * 17}，用于验证入库与聚类切分逻辑。\n`;

  const fixtureDocs: Array<{
    id: number;
    sourceGroup: string;
    videoId: string;
    title: string;
    mdPath: string;
    status: string;
    bytes: Buffer;
  }> = [];

  for (let i = 1; i <= 10; i++) {
    const vid = i <= 8 ? `BV1test0000${i}` : `ytTest0000${i}`;
    const sg = i <= 8 ? "bili_23191782" : "yt_wujixuanshi";
    const text = makeUniqueText(i);
    fixtureDocs.push({
      id: i,
      sourceGroup: sg,
      videoId: vid,
      title: `测试讲稿 ${i}`,
      mdPath: `data/polished/${sg}/2024-01-${String(i).padStart(2, "0")} - 测试讲稿 ${i} [${vid}].md`,
      status: i % 3 === 0 ? "completed_with_failures" : "completed",
      bytes: Buffer.from(text, "utf8"),
    });
  }
  // Add a 2-part multi-P BV and an exact duplicate of doc 1
  const p1Text = `# 多P课程 p01\n\n第一部分讲解康德先天综合判断的认识论基础，内容独立完整。\n`;
  const p2Text = `# 多P课程 p02\n\n第二部分讲解康德实践理性批判的绝对律令，内容同样独立完整。\n`;
  fixtureDocs.push({
    id: 11,
    sourceGroup: "bili_23191782",
    videoId: "BV1multiP001_p1",
    title: "多P课程 p01",
    mdPath: "data/polished/bili_23191782/2024-02-01 - 多P课程 p01 [BV1multiP001_p1].md",
    status: "completed",
    bytes: Buffer.from(p1Text, "utf8"),
  });
  fixtureDocs.push({
    id: 12,
    sourceGroup: "bili_23191782",
    videoId: "BV1multiP001_p2",
    title: "多P课程 p02",
    mdPath: "data/polished/bili_23191782/2024-02-01 - 多P课程 p02 [BV1multiP001_p2].md",
    status: "completed",
    bytes: Buffer.from(p2Text, "utf8"),
  });
  fixtureDocs.push({
    id: 13,
    sourceGroup: "yt_wujixuanshi",
    videoId: "ytDupOfDoc1",
    title: "YouTube搬运版",
    mdPath: "data/polished/yt_wujixuanshi/2024-01-01 - YouTube搬运版 [ytDupOfDoc1].md",
    status: "completed",
    bytes: Buffer.from(`# 不同标题但正文相同\n\n${makeUniqueText(1).split("\n\n")[1]!}`, "utf8"),
  });

  const dbBuf = await makePolishedDbBuffer(root, fixtureDocs);
  const biliDocs = fixtureDocs.filter((d) => d.sourceGroup === "bili_23191782");
  const ytDocs = fixtureDocs.filter((d) => d.sourceGroup === "yt_wujixuanshi");

  const biliTar = createTarGz(biliDocs.map((d) => ({ path: d.mdPath, data: d.bytes })));
  const ytTar = createTarGz(ytDocs.map((d) => ({ path: d.mdPath, data: d.bytes })));
  const dbTar = createTarGz([{ path: "data/db/polished.db", data: dbBuf }]);

  const manifestObj = {
    schema_version: 2,
    tag,
    repo,
    modules: ["polished"],
    groups: ["bili_23191782", "yt_wujixuanshi"],
    assets: [
      {
        name: "polished-bili_23191782-md.tar.gz",
        module: "polished",
        group: "bili_23191782",
        kind: "markdown",
        files: biliDocs.length,
        raw_bytes: 1000,
        archive_bytes: biliTar.length,
        sha256: sha256Buffer(biliTar),
      },
      {
        name: "polished-yt_wujixuanshi-md.tar.gz",
        module: "polished",
        group: "yt_wujixuanshi",
        kind: "markdown",
        files: ytDocs.length,
        raw_bytes: 1000,
        archive_bytes: ytTar.length,
        sha256: sha256Buffer(ytTar),
      },
      {
        name: "polished-db.tar.gz",
        module: "polished",
        group: "_meta",
        kind: "sqlite-db",
        files: 1,
        raw_bytes: dbBuf.length,
        archive_bytes: dbTar.length,
        sha256: sha256Buffer(dbTar),
      },
    ],
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8");
  const sumsText = [
    `${sha256Buffer(biliTar)}  polished-bili_23191782-md.tar.gz`,
    `${sha256Buffer(ytTar)}  polished-yt_wujixuanshi-md.tar.gz`,
    `${sha256Buffer(dbTar)}  polished-db.tar.gz`,
    `${sha256Buffer(manifestBuf)}  MANIFEST.json`,
  ].join("\n") + "\n";

  const remoteAssets = new Map<string, Buffer>([
    ["SHA256SUMS.txt", Buffer.from(sumsText, "utf8")],
    ["MANIFEST.json", manifestBuf],
    ["polished-bili_23191782-md.tar.gz", biliTar],
    ["polished-yt_wujixuanshi-md.tar.gz", ytTar],
    ["polished-db.tar.gz", dbTar],
  ]);

  let fetchCalls = 0;
  const mockFetch: FetchLike = async (url) => {
    fetchCalls++;
    const name = decodeURIComponent(url.split("/").pop() ?? "");
    const payload = remoteAssets.get(name);
    if (!payload) return new Response("not found", { status: 404 });
    return new Response(new Uint8Array(payload), { status: 200 });
  };

  const cacheDir = join(root, "releases");

  // 1. Fetch & verify & extract
  const fetched1 = await fetchWeimingziRelease({ repo, tag, cacheDir, fetchFn: mockFetch });
  assert.equal(fetchCalls, 5);
  assert.equal(fetched1.downloadedAssets.length, 3);
  assert.equal(fetched1.reusedExtraction, false);
  assert.equal(fetched1.extractedFiles, fixtureDocs.length + 1);

  // 2. Second fetch reuses cache with ZERO network calls
  const fetched2 = await fetchWeimingziRelease({ repo, tag, cacheDir, fetchFn: mockFetch });
  assert.equal(fetchCalls, 5);
  assert.equal(fetched2.downloadedAssets.length, 0);
  assert.equal(fetched2.reusedAssets.length, 3);
  assert.equal(fetched2.reusedExtraction, true);

  // 3. Source reader verifies SHA-256 of all 13 docs
  const loadedDocs = await readPolishedSourceDocs({ sourceDir: fetched1.extractedDir });
  assert.equal(loadedDocs.length, 13);

  // 4. Plan preview (read-only, pipeline-neutral)
  const plan = await planWeimingziIngestWorkflow({
    sourceDir: fetched1.extractedDir,
  });
  assert.equal(plan.stats.totalDocs, 13);
  assert.equal(plan.stats.keptDocs, 12); // 1 exact dup marked kept=false, both multi-P parts kept
  assert.equal(plan.stats.dedupedDocs, 1);
  assert.equal(plan.stats.totalClusters, 11); // 10 unique + 1 multi-P cluster (dup merged into doc 1)

  // 5. Dry-run creates zero DB files
  const dryDir = join(root, "dry-dbs");
  const dryRes = await runWeimingziIngestWorkflow({
    sourceDir: fetched1.extractedDir,
    corpusDbPath: join(dryDir, "weimingzi-corpus.sqlite"),
    dryRun: true,
  });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.stats.totalDocs, 13);
  assert.equal(existsSync(dryDir), false);

  // 6. Status on missing DB reports exists=false without creating the file
  const corpusDb = join(root, "weimingzi-corpus.sqlite");
  const missingStatus = getWeimingziCorpusStatusWorkflow({ corpusDbPath: corpusDb });
  assert.equal(missingStatus.exists, false);
  assert.equal(existsSync(corpusDb), false);

  // 7. Run writes all 13 verbatim docs (12 kept + 1 deduped) & edges into neutral corpus DB
  const manifestPath = join(root, "ingest-manifest.json");
  const run1 = await runWeimingziIngestWorkflow({
    sourceDir: fetched1.extractedDir,
    corpusDbPath: corpusDb,
    tag,
    repo,
    manifestOutPath: manifestPath,
  });
  assert.equal(run1.insertedDocs, 13);
  assert.equal(run1.updatedDocs, 0);
  assert.equal(run1.unchangedDocs, 0);
  assert.equal(run1.savedEdges, 2); // 1 multi_p edge + 1 exact_duplicate edge
  assert.ok(existsSync(manifestPath));

  // Verify standalone DB contents directly
  const store = new WeimingziCorpusStore(corpusDb, { readOnly: true });
  try {
    const allDocs = store.listDocuments();
    const keptDocs = store.listDocuments({ keptOnly: true });
    assert.equal(allDocs.length, 13);
    assert.equal(keptDocs.length, 12);
    const dupRow = allDocs.find((d) => d.videoId === "ytDupOfDoc1");
    assert.ok(dupRow);
    assert.equal(dupRow.kept, false);
    assert.equal(dupRow.dedupeReason, "exact_duplicate");
    assert.equal(dupRow.duplicateOfVideoId, "BV1test00001");
    const p1Row = allDocs.find((d) => d.videoId === "BV1multiP001_p1");
    const p2Row = allDocs.find((d) => d.videoId === "BV1multiP001_p2");
    assert.ok(p1Row && p2Row);
    assert.equal(p1Row.clusterId, p2Row.clusterId);
    assert.equal(p1Row.kept, true);
    assert.equal(p2Row.kept, true);
  } finally {
    store.close();
  }

  // 8. Idempotent rerun changes 0 rows
  const run2 = await runWeimingziIngestWorkflow({
    sourceDir: fetched1.extractedDir,
    corpusDbPath: corpusDb,
    tag,
    repo,
  });
  assert.equal(run2.insertedDocs, 0);
  assert.equal(run2.updatedDocs, 0);
  assert.equal(run2.unchangedDocs, 13);

  // 9. Read-only status reflects exact neutral corpus state
  const status = getWeimingziCorpusStatusWorkflow({ corpusDbPath: corpusDb });
  assert.equal(status.exists, true);
  assert.equal(status.totalDocuments, 13);
  assert.equal(status.keptDocuments, 12);
  assert.equal(status.dedupedDocuments, 1);
  assert.equal(status.totalClusters, 11);
  assert.equal(status.totalEdges, 2);
  assert.equal(status.latestRun?.sourceTag, tag);
});

test("ingest domain has zero imports from sft/eval/cot and CLI validates options cleanly", async (t) => {
  const dir = await tempDir(t, "ingest-cli-err-");
  const corpusDb = join(dir, "should-not-exist.sqlite");

  // Static boundary check: src/ingest must stay strictly neutral (zero sft/eval/cot imports)
  const ingestDir = join(process.cwd(), "src", "ingest");
  const files = (await readdir(ingestDir)).filter((f) => f.endsWith(".ts"));
  for (const file of files) {
    const src = await readFile(join(ingestDir, file), "utf8");
    assert.doesNotMatch(src, /from\s+["']\.\.\/(sft|eval|cot|textbook)\//, `${file} must not import downstream domains`);
  }

  await assert.rejects(runCli(["ingest", "unknown", "plan"]), /未知 ingest 语料集/);
  await assert.rejects(runCli(["ingest", "textbook", "plan"]), /尚未实现/);
  await assert.rejects(runCli(["ingest", "weimingzi", "badaction"]), /未知 ingest weimingzi 动作/);

  // status on nonexistent DB exits cleanly without creating files
  await runCli(["ingest", "weimingzi", "status", "--corpus-db", corpusDb]);
  assert.deepEqual(await readdir(dir), []);
});

test("rule-based corpus classifier enforces music/empty/duplicate exclusion, notice tagging, and lossless on-read normalization", () => {
  assert.equal(
    normalizeCorpusText("\uFEFF# 标题  \r\n\r\n第一段\u200B内容\x07。  \r\n\r\n\r\n第二段。\t\r\n\r\n"),
    "# 标题\n\n第一段内容。\n\n第二段。\n",
  );

  const lectureBody =
    "这是一个完整的哲学讲稿正文，系统讲解黑格尔辩证法与康德认识论之间的结构性差异，包含足够长度的论述以确保不属于极短片段。".repeat(
      3,
    );

  // 1. Normal lecture -> lecture, usable=true
  assert.deepEqual(
    classifyCorpusDocument({
      id: 1,
      title: "【主义主义】哲学意识形态大全",
      durationSec: 600,
      kept: true,
      content: `# 【主义主义】哲学意识形态大全\n\n${lectureBody}\n`,
    }),
    { docId: 1, docKind: "lecture", usable: true, excludeReason: null, bodyChars: lectureBody.length },
  );

  // 2. Polisher placeholder & empty low-density -> invalid, usable=false, excludeReason=empty
  const placeholder = classifyCorpusDocument({
    id: 2,
    title: "【主义主义】无声版：神创论（1-2-1）",
    durationSec: 922,
    kept: true,
    content: "# 【主义主义】无声版：神创论（1-2-1）\n\n（本片段无实质内容，仅为语气填充词，已清理，无可保留文本。）\n",
  });
  assert.equal(placeholder.docKind, "invalid");
  assert.equal(placeholder.usable, false);
  assert.equal(placeholder.excludeReason, "empty");

  const empty = classifyCorpusDocument({
    id: 3,
    title: "【植青俱乐部】项目记录_1_2023_10",
    durationSec: 148.5,
    kept: true,
    content: "# 【植青俱乐部】项目记录_1_2023_10\n\n啊！\n",
  });
  assert.equal(empty.docKind, "invalid");
  assert.equal(empty.usable, false);
  assert.equal(empty.excludeReason, "empty");

  // 3. Pure music cover -> music, usable=false, excludeReason=music
  const cover = classifyCorpusDocument({
    id: 4,
    title: "【唱歌酬宾】7-22 沧海一声笑",
    durationSec: 259,
    kept: true,
    content: "# 【唱歌酬宾】7-22 沧海一声笑\n\n沧海一声笑，滔滔两岸潮。浮沉随浪，只记今朝。苍天笑，纷纷世上潮。谁负谁胜出，天知晓。\n",
  });
  assert.equal(cover.docKind, "music");
  assert.equal(cover.usable, false);
  assert.equal(cover.excludeReason, "music");

  // 4. Philosophy-via-song is protected as lecture
  const songPhil = classifyCorpusDocument({
    id: 5,
    title: "【唱歌讲哲学】刘小慧《加减乘除》——破除庸俗哲学的灵感来源",
    durationSec: 428,
    kept: true,
    content: `# 【唱歌讲哲学】刘小慧《加减乘除》\n\n${lectureBody}\n`,
  });
  assert.equal(songPhil.docKind, "lecture");
  assert.equal(songPhil.usable, true);

  // 5. Notice / admin -> notice, usable=true (not hard-excluded)
  const notice = classifyCorpusDocument({
    id: 6,
    title: "【重要公告】我回信的方式",
    durationSec: 300,
    kept: true,
    content: `# 【重要公告】我回信的方式\n\n${lectureBody}\n`,
  });
  assert.equal(notice.docKind, "notice");
  assert.equal(notice.usable, true);
  assert.equal(notice.excludeReason, null);

  // 6. 1-minute micro-lesson -> lecture, usable=true
  const micro = classifyCorpusDocument({
    id: 7,
    title: "一分钟哲学课 p04 现象",
    durationSec: 60.65,
    kept: true,
    content: "# 一分钟哲学课 p04 现象\n\n第三个环节叫现象。现象和本体是一个对子。或者说，场域本身如何向我们显现，本体又如何向我们显现？只有当主体存在的时候，才有现象可言。\n",
  });
  assert.equal(micro.docKind, "lecture");
  assert.equal(micro.usable, true);

  // 7. Duplicate -> keeps real docKind, usable=false, excludeReason=duplicate
  const dup = classifyCorpusDocument({
    id: 8,
    title: "【主义主义】重复切片",
    durationSec: 600,
    kept: false,
    content: `# 【主义主义】重复切片\n\n${lectureBody}\n`,
  });
  assert.equal(dup.docKind, "lecture");
  assert.equal(dup.usable, false);
  assert.equal(dup.excludeReason, "duplicate");
});

test("cleanWeimingziCorpusWorkflow annotates documents in-place without deleting rows or duplicating text", async (t) => {
  const root = await tempDir(t, "ingest-clean-e2e-");
  const corpusDb = join(root, "weimingzi-corpus.sqlite");

  const longLecture =
    "今天我们系统讨论黑格尔《逻辑学》中存在论与本质论的辩证过渡，探讨纯粹存在与无的统一如何构成生成的第一个具体环节，并进一步分析定在、某物与他物、有限性与无限性之间的内在矛盾。".repeat(
      3,
    );
  const noticeBody =
    "这是一条专门用于说明来信渠道与日常沟通安排的频道公告，提醒大家按照固定格式发送邮件并注明主题分类，以便团队及时整理和回复。".repeat(
      3,
    );

  const seedDocs: PolishedSourceDoc[] = [
    {
      id: 1,
      sourceGroup: "bili_23191782",
      videoId: "BV1clean00001",
      videoKey: "BV1clean00001",
      uploadDate: "2024-01-01",
      title: "【主义主义】辩证法导论",
      sourceUrl: null,
      durationSec: 600,
      polishedMdPath: "data/polished/bili_23191782/1.md",
      status: "completed",
      outputChars: longLecture.length,
      outputBytes: Buffer.byteLength(longLecture, "utf8"),
      outputSha256: sha256Hex(longLecture),
      auditHigh: 0,
      revisionFailed: 0,
      content: `# 【主义主义】辩证法导论  \n\n${longLecture}\u200B\n`,
      contentSha256: sha256Hex(`# 【主义主义】辩证法导论  \n\n${longLecture}\u200B\n`),
    },
    {
      id: 2,
      sourceGroup: "bili_23191782",
      videoId: "BV1clean00002",
      videoKey: "BV1clean00002",
      uploadDate: "2024-01-02",
      title: "【翻唱】尘缘",
      sourceUrl: null,
      durationSec: 240,
      polishedMdPath: "data/polished/bili_23191782/2.md",
      status: "completed",
      outputChars: 60,
      outputBytes: 120,
      outputSha256: sha256Hex("cover"),
      auditHigh: 0,
      revisionFailed: 0,
      content: "# 【翻唱】尘缘\n\n多少深情独向寂寞，人生风波，自在花开花又落，不管世间沧桑如何，满腹相思都沉默。\n",
      contentSha256: sha256Hex("# 【翻唱】尘缘\n\n多少深情独向寂寞，人生风波，自在花开花又落，不管世间沧桑如何，满腹相思都沉默。\n"),
    },
    {
      id: 3,
      sourceGroup: "bili_23191782",
      videoId: "BV1clean00003",
      videoKey: "BV1clean00003",
      uploadDate: "2024-01-03",
      title: "【公告】联系我的方式",
      sourceUrl: null,
      durationSec: 200,
      polishedMdPath: "data/polished/bili_23191782/3.md",
      status: "completed",
      outputChars: noticeBody.length,
      outputBytes: Buffer.byteLength(noticeBody, "utf8"),
      outputSha256: sha256Hex("notice"),
      auditHigh: 0,
      revisionFailed: 0,
      content: `# 【公告】联系我的方式\n\n${noticeBody}\n`,
      contentSha256: sha256Hex(`# 【公告】联系我的方式\n\n${noticeBody}\n`),
    },
    {
      id: 4,
      sourceGroup: "bili_23191782",
      videoId: "BV1clean00004",
      videoKey: "BV1clean00004",
      uploadDate: "2024-01-04",
      title: "【主义主义】无声版",
      sourceUrl: null,
      durationSec: 900,
      polishedMdPath: "data/polished/bili_23191782/4.md",
      status: "completed",
      outputChars: 40,
      outputBytes: 100,
      outputSha256: sha256Hex("silent"),
      auditHigh: 0,
      revisionFailed: 0,
      content: "# 【主义主义】无声版\n\n（本片段无实质内容，仅为语气填充词，已清理，无可保留文本。）\n",
      contentSha256: sha256Hex("# 【主义主义】无声版\n\n（本片段无实质内容，仅为语气填充词，已清理，无可保留文本。）\n"),
    },
  ];

  const clustered = clusterAndDedupDocs(seedDocs, { dedup: true });
  const seedStore = new WeimingziCorpusStore(corpusDb);
  try {
    seedStore.saveIngestBatch({
      sourceRepo: "chosenecho/weimingzi_archive",
      sourceTag: "test-r2",
      sourceDir: root,
      dedupEnabled: true,
      totalClusters: clustered.stats.totalClusters,
      docs: clustered.docs,
      edges: clustered.edges,
    });
  } finally {
    seedStore.close();
  }

  // 1. Before clean: read-only status reports cleaning=null
  const preStatus = getWeimingziCorpusStatusWorkflow({ corpusDbPath: corpusDb });
  assert.equal(preStatus.exists, true);
  assert.equal(preStatus.cleaning, null);

  // 2. Dry-run previews without mutating DB
  const dryRes = await cleanWeimingziCorpusWorkflow({ corpusDbPath: corpusDb, dryRun: true });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.summary.usableDocs, 2);
  assert.equal(dryRes.summary.excludedDocs, 2);
  assert.equal(dryRes.updatedDocs, 0);
  const stillPre = getWeimingziCorpusStatusWorkflow({ corpusDbPath: corpusDb });
  assert.equal(stillPre.exists, true);
  assert.equal(stillPre.cleaning, null);

  // 3. Formal clean updates 4 rows & writes Markdown report
  const reportMd = join(root, "clean-report.md");
  const clean1 = await cleanWeimingziCorpusWorkflow({
    corpusDbPath: corpusDb,
    reportOutPath: reportMd,
  });
  assert.equal(clean1.updatedDocs, 4);
  assert.equal(clean1.unchangedDocs, 0);
  assert.ok(existsSync(reportMd));
  const mdText = await readFile(reportMd, "utf8");
  assert.match(mdText, /BV1clean00002/);
  assert.match(mdText, /BV1clean00003/);

  // 4. Idempotent rerun changes 0 rows
  const clean2 = await cleanWeimingziCorpusWorkflow({ corpusDbPath: corpusDb });
  assert.equal(clean2.updatedDocs, 0);
  assert.equal(clean2.unchangedDocs, 4);

  // 5. Verify raw rows untouched, on-read normalization works, and status reflects exact counts
  const verifyStore = new WeimingziCorpusStore(corpusDb, { readOnly: true });
  try {
    assert.equal(verifyStore.listDocuments().length, 4);
    const rawDoc1 = verifyStore.listDocuments().find((d) => d.videoId === "BV1clean00001")!;
    assert.ok(rawDoc1.content.includes("\u200B"));

    const cleanLectures = verifyStore.listDocuments({
      usableOnly: true,
      docKinds: ["lecture"],
      normalize: true,
    });
    assert.equal(cleanLectures.length, 1);
    assert.equal(cleanLectures[0]!.videoId, "BV1clean00001");
    assert.equal(cleanLectures[0]!.content.includes("\u200B"), false);

    const status = verifyStore.getStatus();
    assert.equal(status.cleaning?.cleanedDocs, 4);
    assert.equal(status.cleaning?.usableDocs, 2);
    assert.equal(status.cleaning?.excludedDocs, 2);
    assert.equal(status.cleaning?.byDocKind.lecture, 1);
    assert.equal(status.cleaning?.byDocKind.notice, 1);
    assert.equal(status.cleaning?.byDocKind.music, 1);
    assert.equal(status.cleaning?.byDocKind.invalid, 1);
  } finally {
    verifyStore.close();
  }
});
