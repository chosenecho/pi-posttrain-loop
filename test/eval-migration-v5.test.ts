import test from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EVAL_SCHEMA_V3_SQL } from "../src/eval/store/schema-sql.js";
import { ensureProbeBuildSchema } from "../src/eval/store/build-plan-schema.js";
import { ensureRunOwnerColumn } from "../src/shared/task-store.js";
import { migrateEvalDatabase } from "../src/eval/store/migration.js";
import { EvalStore } from "../src/eval/store/index.js";

function createLegacy(path: string, version: "3" | "4"): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(EVAL_SCHEMA_V3_SQL);
  if (version === "4") {
    ensureProbeBuildSchema(db);
    ensureRunOwnerColumn(db, "probe_runs");
    ensureRunOwnerColumn(db, "eval_runs");
  }
  db.prepare("INSERT INTO eval_meta VALUES('schema_version',?)").run(version);
  db.exec(`
    INSERT INTO source_materials(video_id,video_key,content,content_sha256,split_snapshot,imported_at)
      VALUES('v','v','body','s','test','now');
    INSERT INTO probe_runs(kind,status,config_json,prompts_json,skills_json,started_at)
      VALUES('probe_build','completed','{}','{}','[]','now');
    INSERT INTO probes(run_id,source_material_id,slot_index,probe_type,persona,question,anchor,trap,status,created_at,updated_at)
      VALUES(1,1,1,'answer','p','q','a','','accepted','now','now');
    INSERT INTO probe_calibrations(probe_id,turn_no,bare_model,grader_model,bare_answer,behavior_ok,score,detail_json,created_at)
      VALUES(1,1,'b','g','a',1,90,'{}','now');
  `);
  return db;
}

test("explicit v4 to v5 migration preserves legacy rows read-only without inventing verified batches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eval-v5-"));
  const path = join(dir, "eval.sqlite");
  try {
    createLegacy(path, "4").close();
    assert.throws(() => new EvalStore(path), /eval_migration_required/);
    const readOnly = new EvalStore(path, { readOnly: true });
    try {
      assert.equal(readOnly.getBatchState("calibration", 1).provenance, "legacy_unverified");
    } finally { readOnly.close(); }
    const dry = await migrateEvalDatabase(path, { dryRun: true });
    assert.equal(dry.toVersion, "5");
    assert.equal(dry.legacyUnverified.calibrations, 1);
    const unchanged = new DatabaseSync(path);
    try {
      assert.equal(unchanged.prepare("SELECT value FROM eval_meta WHERE key='schema_version'").get()!.value, "4");
    } finally { unchanged.close(); }
    const report = await migrateEvalDatabase(path);
    assert.equal(report.fromVersion, "4");
    assert.equal(report.after.counts.evaluation_batches, 0);
    assert.equal(report.before.legacyDataSha256, report.after.legacyDataSha256);
    const writable = new EvalStore(path);
    try {
      assert.equal(writable.getBatchState("calibration", 1).provenance, "legacy_unverified");
      assert.throws(() => writable.saveCalibration({
        probeId: 1, turnNo: 1, bareModel: "b", graderModel: "g", bareAnswer: "changed",
        behaviorOk: true, score: 10, detail: {},
      }), /legacy_read_only/);
    } finally { writable.close(); }
    assert.equal((await migrateEvalDatabase(path)).migrated, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const version of ["3", "4"] as const) {
  test(`successful v${version} migration backup restores committed WAL data at an independent legacy path`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-v5-restore-"));
    const path = join(dir, "eval.sqlite");
    const backupPath = join(dir, "before.sqlite");
    const restoredPath = join(dir, "restored.sqlite");
    const fixture = createLegacy(path, version);
    try {
      fixture.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
      fixture.exec(`INSERT INTO source_materials(video_id,video_key,content,content_sha256,split_snapshot,imported_at)
        VALUES('wal-source','wal-source','committed WAL content','wal-hash','test','now')`);
      const before = fixture.prepare("SELECT * FROM source_materials ORDER BY id").all();
      const report = await migrateEvalDatabase(path, { backupPath });
      assert.equal(report.fromVersion, version);
      assert.equal(report.toVersion, "5");
      assert.deepEqual(report.integrityCheck, ["ok"]);
      fixture.exec(`INSERT INTO source_materials(video_id,video_key,content,content_sha256,split_snapshot,imported_at)
        VALUES('v5-only','v5-only','new upgraded data','v5-hash','test','now')`);
      await copyFile(backupPath, restoredPath);
      const restored = new DatabaseSync(restoredPath, { readOnly: true });
      try {
        assert.equal(restored.prepare("SELECT value FROM eval_meta WHERE key='schema_version'").get()!.value, version);
        assert.deepEqual(restored.prepare("SELECT * FROM source_materials ORDER BY id").all(), before);
        assert.deepEqual(restored.prepare("PRAGMA integrity_check").all().map(row => row.integrity_check), ["ok"]);
        assert.deepEqual(restored.prepare("PRAGMA foreign_key_check").all(), []);
        assert.equal(restored.prepare("SELECT name FROM sqlite_master WHERE name='evaluation_batches'").get(), undefined);
      } finally { restored.close(); }
      const legacyReader = new EvalStore(restoredPath, { readOnly: true });
      try { assert.equal(legacyReader.getBatchState("calibration", 1).provenance, "legacy_unverified"); }
      finally { legacyReader.close(); }
      assert.equal(fixture.prepare("SELECT count(*) AS n FROM source_materials").get()!.n, before.length + 1);
    } finally {
      fixture.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
  test(`failure at v5 publication rolls the entire v${version} migration back and retains its original backup`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-v5-rollback-"));
    const path = join(dir, "eval.sqlite");
    const backupPath = join(dir, "before.sqlite");
    try {
      const fixture = createLegacy(path, version);
      const calibration = fixture.prepare("SELECT * FROM probe_calibrations").get();
      fixture.exec(`
        CREATE TRIGGER fail_v5 BEFORE UPDATE OF value ON eval_meta
        WHEN NEW.value='5' BEGIN SELECT RAISE(ABORT,'fixture_v5_failure'); END;
      `);
      fixture.close();
      await assert.rejects(migrateEvalDatabase(path, { backupPath }), /fixture_v5_failure/);
      for (const filename of [path, backupPath]) {
        const saved = new DatabaseSync(filename, { readOnly: true });
        try {
          assert.equal(saved.prepare("SELECT value FROM eval_meta WHERE key='schema_version'").get()!.value, version);
          assert.deepEqual(saved.prepare("SELECT * FROM probe_calibrations").get(), calibration);
          assert.equal(saved.prepare("SELECT name FROM sqlite_master WHERE name='evaluation_batches'").get(), undefined);
          assert.equal(saved.prepare("SELECT name FROM sqlite_master WHERE name='legacy_probe_calibrations_update'").get(), undefined);
          if (version === "3") {
            assert.equal(saved.prepare("SELECT name FROM sqlite_master WHERE name='probe_build_plans'").get(), undefined);
          }
        } finally { saved.close(); }
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}
