import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import { CorpusRepository } from "../src/sft/store/corpus-repo.js";
import { DataMakerStore } from "../src/sft/store/index.js";
import { isFormalTrainingRun } from "../src/sft/export-policy.js";
import { getSftStatus } from "../src/sft/workflows.js";
import { ALL_SFT_PROFILES } from "../src/shared/types.js";
import { clusterAndDedupDocs } from "../src/ingest/cluster.js";
import { decidePair, selectPairCandidates, type ScreenedCandidate } from "../src/dpo/pairing.js";
import { splitThinkAndAnswer } from "../src/dpo/rules.js";
import { sha256Hex } from "../src/shared/utils.js";
import { populateSftExportFixture } from "./fixtures/sft-export.js";

const extended = !!process.env.EXTENDED_PROPERTIES;
fc.configureGlobal({ seed: Number(process.env.PROPERTY_SEED ?? 271828), numRuns: extended ? 1000 : 100 });

test("ingest: multi-part and cross-platform duplicates stay in one cluster", () => {
  fc.assert(
    fc.property(fc.uuid(), fc.boolean(), (seed, reverse) => {
      const docs = ["BV1234567890/P001", "BV1234567890/P002", "mirror"].map((videoId, i) => {
        const content = (i === 1 ? "独立材料" : seed).repeat(80);
        const hash = sha256Hex(content);
        return {
          id: i + 1,
          sourceGroup: "fixture",
          videoId,
          videoKey: videoId.split("/")[0],
          uploadDate: null,
          title: videoId,
          sourceUrl: null,
          durationSec: null,
          polishedMdPath: videoId,
          status: "ok",
          outputChars: content.length,
          outputBytes: Buffer.byteLength(content),
          outputSha256: hash,
          auditHigh: 0,
          revisionFailed: 0,
          content,
          contentSha256: hash,
        };
      });
      const result = clusterAndDedupDocs(reverse ? docs.reverse() : docs);
      assert.equal(result.clusters.length, 1);
      assert.equal(result.stats.keptDocs, 2);
      assert.equal(result.stats.dedupedByReason.exact_duplicate, 1);
      assert.equal(clusterAndDedupDocs(docs, { dedup: false }).stats.keptDocs, 3);
    }),
  );
});

test("DPO: split and inline reasoning give the same answer, malformed tags never pass silently", () => {
  fc.assert(
    fc.property(fc.uuid(), fc.uuid(), (reason, answer) => {
      const split = splitThinkAndAnswer(answer, reason);
      assert.equal(split.answer, answer);
      assert.equal(split.thinking, reason);
      assert.deepEqual(splitThinkAndAnswer(split.inlineText), split);
      assert.ok(splitThinkAndAnswer("<think>" + reason).thinkTagMalformed);
    }),
  );
});

test("5806478: training eligibility agrees with the independent acceptance table", () => {
  const valid = { id: 1, kind: "answer_judge", status: "completed", exportPolicy: { training_enabled: true } };
  for (const status of ["completed", "interrupted"]) {
    for (const mode of [
      undefined,
      "live",
      "sqlite-batch",
      "sqlite-judge",
      "sqlite-batch-no-skill",
      "sqlite-judge-no-skill",
    ]) {
      for (const training_enabled of [1, true]) {
        const row = { ...valid, status, config: { mode }, exportPolicy: { training_enabled, split: "train" } };
        assert.ok(isFormalTrainingRun(row));
        fc.assert(
          fc.property(fc.string({ minLength: 1 }), (bad) => {
            if (bad !== "answer_judge") assert.ok(!isFormalTrainingRun({ ...row, kind: bad }));
            assert.ok(!isFormalTrainingRun({ ...row, importKey: bad }));
            if (bad !== "train")
              assert.ok(!isFormalTrainingRun({ ...row, exportPolicy: { training_enabled, split: bad } }));
          }),
          { numRuns: 10 },
        );
      }
    }
  }
  for (const training_enabled of [false, 0, 2, "true", "1", null, undefined]) {
    assert.ok(!isFormalTrainingRun({ ...valid, exportPolicy: { training_enabled } }));
  }
  assert.ok(isFormalTrainingRun(valid));
  assert.ok(!isFormalTrainingRun({ ...valid, config: { mode: "demo" } }));
  for (const status of [undefined, "error", "running"]) assert.ok(!isFormalTrainingRun({ ...valid, status }));
});

test("status counts material rows by SHA and profile without fetching any text", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ppl-prop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "status.db");
  const store = new DataMakerStore(dbPath);
  try {
    populateSftExportFixture(store);
  } finally {
    store.close();
  }
  const profiles = [...ALL_SFT_PROFILES];
  const prepare = DatabaseSync.prototype.prepare;
  let projectedText = false;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (/^\s*SELECT\s+[^;]*?\bcontent\b[^;]*?\bFROM\s+(materials|questions)\b/i.test(sql)) projectedText = true;
    return prepare.call(this, sql);
  });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("BEGIN");
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            hash: fc.integer({ min: 0, max: 6 }),
            profile: fc.constantFrom(...profiles, "legacy"),
            type: fc.constantFrom("question", "completed", "error", "none"),
          }),
          { minLength: 1, maxLength: 25 },
        ),
        fc.option(fc.constantFrom(...profiles), { nil: undefined }),
        fc.integer({ min: 1, max: 3 }),
        async (records, profile, maxTurns) => {
          db.exec(
            "DELETE FROM questions WHERE id>6; DELETE FROM model_calls WHERE id>10000; DELETE FROM materials WHERE id>6; DELETE FROM runs WHERE id>10000;",
          );
          for (const [i, r] of records.entries()) {
            const id = i + 10001;
            db.prepare("INSERT INTO materials VALUES(?,?,?, ?,NULL,'now')").run(
              id,
              "v" + i,
              "text" + i,
              String(r.hash).repeat(64),
            );
            db.prepare(
              "INSERT INTO runs(id,kind,status,started_at,max_attempts,config_json,prompts_json,skills_json,export_policy_json) VALUES(?,'question_generation','completed','now',1,?,'{}','[]','{}')",
            ).run(id, JSON.stringify(r.profile === "legacy" ? {} : { profile: r.profile.toUpperCase() }));
            if (r.type === "question")
              db.prepare(
                "INSERT INTO questions(id,material_id,question,generation_run_id,created_at) VALUES(?,?,'q',?,'now')",
              ).run(id, id, id);
            else if (r.type !== "none")
              db.prepare(
                "INSERT INTO model_calls(id,run_id,material_id,role,status,input_refs_json,started_at) VALUES(?,?,?,'question',?,'{}','now')",
              ).run(id, id, id, r.type);
          }
          db.exec("COMMIT");
          const report = await getSftStatus({ dbPath, profile, maxTurns });
          const processed = (p?: string) =>
            records.filter((row) =>
              records.some(
                (r) => r.hash === row.hash && (!p || p === r.profile) && ["question", "completed"].includes(r.type),
              ),
            ).length + (p ? 0 : 6);
          const corpus = new CorpusRepository(db);
          const selectedProfile = profile ?? "medium";
          const pending = records.flatMap((row, i) =>
            records.some(
              (r) => r.hash === row.hash && r.profile === selectedProfile && ["question", "completed"].includes(r.type),
            )
              ? []
              : [10001 + i],
          );
          const expected = [1, 2, 3, 4, 5, 6, ...pending];
          assert.deepEqual(
            corpus.materialKeys(selectedProfile).map((m) => m.id),
            expected,
          );
          const limit = maxTurns + 6;
          assert.deepEqual(
            corpus.materialKeys(selectedProfile, limit).map((m) => m.id),
            expected.slice(0, limit),
          );
          assert.equal(corpus.materialKeys().length, 6 + records.length);
          assert.equal(report.totalMaterials, 6 + records.length);
          assert.equal(report.processedMaterials, processed(profile));
          for (const p of profiles)
            assert.deepEqual(report.processedByProfile[p], {
              processedMaterials: processed(p),
              unprocessedMaterials: report.totalMaterials - processed(p),
            });
          assert.equal(
            report.unjudgedQuestionsForMaxTurns,
            records.filter((r) => r.type === "question" && (!profile || profile === r.profile)).length +
              (profile || maxTurns === 2 ? 0 : 6),
          );
          db.exec("BEGIN");
        },
      ),
      { numRuns: extended ? 200 : 16 },
    );
    assert.equal(projectedText, false, "status projected corpus text");
  } finally {
    db.close();
  }
});

test("DPO selects the first best eligible answer and only accepts a consistent eligible winner", () => {
  const screen = fc.record({
    eligibleChosen: fc.boolean(), score: fc.integer({ min: 0, max: 100 }), aiTone: fc.constantFrom(0 as const, 1 as const, 2 as const),
    hedging: fc.boolean(), stanceOk: fc.boolean(), hallucinated: fc.boolean(), reason: fc.constant("fixture"),
  });
  const vote = fc.record({
    winner: fc.constantFrom("A" as const, "B" as const, "tie" as const), margin: fc.constantFrom("clear_win" as const, "slight_win" as const, "tie" as const),
    reason: fc.constant("fixture"),
  });
  fc.assert(fc.property(fc.array(screen, { minLength: 2, maxLength: 16 }), vote, vote, fc.boolean(),
    (screens, forward, reverse, allowSlight) => {
      const pool: ScreenedCandidate[] = screens.map((screen, id) => ({ sample: { id, answerText: "" }, screen }));
      const pair = selectPairCandidates(pool, 15);
      const hi = pool.filter(c => c.screen.eligibleChosen).sort((a, b) => b.screen.score - a.screen.score)[0];
      if (!hi) return assert.equal(pair, null);

      const others = pool.filter(c => c !== hi);
      const penalty = ({ screen: s }: ScreenedCandidate) =>
        2 * Number(s.hedging) + 2 * Number(s.aiTone === 2) + Number(!s.stanceOk);
      const bad = others.filter(c => !c.screen.eligibleChosen || c.screen.hallucinated || penalty(c) > 0);
      const lowest = (a: ScreenedCandidate, b: ScreenedCandidate) => a.screen.score - b.screen.score;
      const lo = bad.sort((a, b) => penalty(b) - penalty(a) || lowest(a, b))[0] ?? others.sort(lowest)[0]!;
      if (!bad.length && hi.screen.score - lo.screen.score < 15) return assert.equal(pair, null);
      assert.deepEqual(pair, { hi, lo });

      const result = decidePair(hi, lo, forward, reverse, allowSlight);
      const winner = forward.winner === "A" ? hi : lo;
      const votesAgree = [forward, reverse].every(v => v.margin !== "tie") &&
        forward.winner !== "tie" && reverse.winner !== "tie" && forward.winner !== reverse.winner;
      const clear = [forward, reverse].filter(v => v.margin === "clear_win").length;
      assert.equal(result.consistent, votesAgree && winner.screen.eligibleChosen);
      assert.equal(result.decision === "accept", result.consistent && clear >= (allowSlight ? 1 : 2));
      if (result.consistent) assert.equal(result.chosenSampleId, winner.sample.id);
    }));
});
