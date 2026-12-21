import assert from "node:assert/strict";
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { seedWeimingziDpoDb } from "../scripts/weimingzi/seed-dpo-db.js";
import { productionCli } from "../src/sft/production/cli.js";
import { ordinary, recipe } from "../src/sft/production/recipe.js";
import { job, openStore } from "../src/sft/production/store.js";
import { produce } from "../src/sft/production/workflow.js";

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "dataset-paths-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, "source.sqlite");
  const input = join(dir, "source.jsonl");
  const material = job({ source: "fixture", text: "合成材料" });
  writeFileSync(input, JSON.stringify(material));
  const { store, close } = openStore(db);
  try {
    const plan = await recipe(ordinary);
    await produce({
      store, recipe: plan, materials: [material], concurrency: 1, model: "mock",
      client: { async execute({ roleId }) {
        const text = roleId === "production.question" ? '{"questions":["Q"]}'
          : roleId === "production.answer" ? "A" : '{"decision":"pass","feedback":"ok"}';
        return { text, toolSteps: [], toolAttempts: [], durationMs: 1 };
      } },
    });
    assert.equal(store.snapshot([material], plan).progress.exportable, 1);
  } finally {
    close();
  }
  const alias = join(dir, "alias.sqlite");
  linkSync(db, alias);
  return { db, alias, input, before: readFileSync(db) };
}

test("DPO seed rejects SFT aliases and SQLite companions before opening the target", async t => {
  const { db, alias, before } = await fixture(t);
  const seed = (dpoDbPath: string, dryRun = false) =>
    seedWeimingziDpoDb({ mainDbPath: db, dpoDbPath, dryRun });
  for (const path of [alias, db, db + "-journal", db + "-wal", db + "-shm", db + ".lock"]) {
    for (const dryRun of [false, true]) {
      assert.throws(() => seed(path, dryRun), /output_path_conflict/);
      assert.deepEqual(readFileSync(db), before);
    }
  }
  const target = db + ".dpo";
  linkSync(db, target + "-wal");
  assert.throws(() => seed(target), /output_path_conflict/);
  assert.equal(existsSync(target), false);
  assert.deepEqual(readFileSync(db), before);
});

test("SFT export and inspect protect the database, its writer lease and SQLite companions", async t => {
  const { db, alias, input, before } = await fixture(t);
  for (const action of ["export", "inspect"]) {
    for (const path of [db + "-journal", db + "-shm", db + "-wal", db + ".lock-journal", db, alias, input]) {
      const existed = existsSync(path);
      await assert.rejects(productionCli([action, "--db", db, "--input", input, "--out", path]), /output_path_conflict/);
      assert.equal(existsSync(path), existed);
      assert.deepEqual(readFileSync(db), before);
    }
  }
});

test("a missing SQLite sidecar cannot become an output directory", async t => {
  const { db, input } = await fixture(t);
  const journal = db + ".lock-journal";
  const target = join(journal, "result.jsonl");
  assert.equal(existsSync(journal), false);
  if (process.platform !== "win32") {
    const literal = join(journal, "..\\result.jsonl");
    assert.throws(() => seedWeimingziDpoDb({ mainDbPath: db, dpoDbPath: literal, dryRun: true }), /output_path_conflict/);
  }
  assert.throws(() => seedWeimingziDpoDb({ mainDbPath: db, dpoDbPath: target, dryRun: true }), /output_path_conflict/);
  await assert.rejects(productionCli(["export", "--db", db, "--input", input, "--out", target]), /output_path_conflict/);
  assert.equal(existsSync(journal), false);
});

test("an SFT database opened through a file symlink also protects the real journal path", async t => {
  const { db, input } = await fixture(t);
  const linked = db + ".link";
  try {
    symlinkSync(db, linked, "file");
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.skip("Windows file symlinks require developer mode or the symlink privilege");
  }
  const journal = db + "-journal";
  await assert.rejects(productionCli(["export", "--db", linked, "--input", input, "--out", journal]), /output_path_conflict/);
  assert.throws(() => seedWeimingziDpoDb({ mainDbPath: linked, dpoDbPath: journal }), /output_path_conflict/);
  assert.equal(existsSync(journal), false);
});
