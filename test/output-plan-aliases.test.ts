import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, realpath, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveAndValidateOutputPlan } from "../src/shared/output-plan.js";
import { DataMakerStore } from "../src/synth/store/index.js";
import { runSynthExportWorkflow } from "../src/synth/workflows.js";
import { runReasoningExportWorkflow } from "../src/reasoning/workflows.js";

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "output-alias-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "main.sqlite");
  const store = new DataMakerStore(dbPath);
  store.close();
  return { dir, dbPath };
}

async function optionalSymlink(t: TestContext, target: string, alias: string, type: "file" | "junction") {
  try { await symlink(target, alias, type); return true; }
  catch (error) {
    if (!(error instanceof Error) || !("code" in error) || !["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP"].includes(String(error.code))) throw error;
    t.skip(`symlink fixture unavailable: ${error.code}`);
    return false;
  }
}

for (const domain of ["synth", "reasoning"] as const) {
  async function exportFiles(dbPath: string, paths: { outPath: string; valOutPath?: string; manifestPath?: string; reviewMdPath?: string }) {
    const options = { dbPath, ...paths, ...(paths.valOutPath !== undefined ? { valRatio: 0.2 } : {}) };
    return domain === "synth" ? runSynthExportWorkflow(options) : runReasoningExportWorkflow(options);
  }

  for (const pair of ["train=manifest", "val=manifest"] as const) {
    test(`${domain} rejects ${pair} before any output write`, async (t) => {
      const { dir, dbPath } = await fixture(t);
      const outPath = join(dir, "train.jsonl");
      const valOutPath = join(dir, "val.jsonl");
      const manifestPath = pair === "train=manifest" ? outPath : valOutPath;
      await writeFile(manifestPath, "existing artifact");
      const files = await readdir(dir);
      const bytes = await readFile(dbPath);
      await assert.rejects(exportFiles(dbPath, { outPath, valOutPath, manifestPath }), /output_path_conflict/);
      assert.equal(await readFile(manifestPath, "utf8"), "existing artifact");
      assert.deepEqual(await readFile(dbPath), bytes);
      assert.deepEqual(await readdir(dir), files);
    });
  }

  for (const kind of ["same", "relative", "dotdot", "hardlink", "symlink", "case", "wal", "shm"] as const) {
    test(`${domain} protects database ${kind} paths before creating output directories`, async (t) => {
      if (kind === "case" && process.platform !== "win32") { t.skip("Windows case alias"); return; }
      const { dir, dbPath } = await fixture(t);
      let protectedPath = dbPath;
      if (kind === "relative") protectedPath = relative(process.cwd(), dbPath);
      if (kind === "dotdot") protectedPath = `${dir}/unused/../main.sqlite`;
      if (kind === "hardlink" || kind === "symlink") {
        protectedPath = join(dir, `${kind}.sqlite`);
        if (kind === "hardlink") await link(dbPath, protectedPath);
        else if (!await optionalSymlink(t, dbPath, protectedPath, "file")) return;
      }
      if (kind === "case") protectedPath = dbPath.toUpperCase();
      if (kind === "wal" || kind === "shm") protectedPath = `${dbPath}-${kind}`;
      const files = await readdir(dir);
      const bytes = await readFile(dbPath);
      await assert.rejects(exportFiles(dbPath, {
        outPath: join(dir, "new-directory", "train.jsonl"), manifestPath: protectedPath,
      }), /output_path_conflict/);
      assert.deepEqual(await readFile(dbPath), bytes);
      assert.deepEqual(await readdir(dir), files);
    });
  }

  test(`${domain} protects physical aliases of existing SQLite companions`, async (t) => {
    const { dir, dbPath } = await fixture(t);
    for (const suffix of ["wal", "shm"]) {
      const companion = `${dbPath}-${suffix}`;
      const alias = join(dir, `alias-${suffix}`);
      await writeFile(companion, "preserved companion");
      await link(companion, alias);
      await assert.rejects(exportFiles(dbPath, {
        outPath: join(dir, "new-output", "train.jsonl"), manifestPath: alias,
      }), /output_path_conflict/);
      assert.equal(await readFile(companion, "utf8"), "preserved companion");
    }
    assert.ok(!(await readdir(dir)).includes("new-output"));
  });

  test(`${domain} detects nonexistent targets through an aliased ancestor`, async (t) => {
    const { dir, dbPath } = await fixture(t);
    const actual = join(dir, "actual");
    const alias = join(dir, "alias");
    await mkdir(actual);
    if (!await optionalSymlink(t, actual, alias, "junction")) return;
    await assert.rejects(exportFiles(dbPath, {
      outPath: join(actual, "missing", "nested", "train.jsonl"),
      valOutPath: join(alias, "missing", "nested", "train.jsonl"),
    }), /output_path_conflict/);
    assert.deepEqual(await readdir(actual), []);
  });

  test(`${domain} detects output hardlink aliases`, async (t) => {
    const { dir, dbPath } = await fixture(t);
    const outPath = join(dir, "train.jsonl");
    const valOutPath = join(dir, "val.jsonl");
    await writeFile(outPath, "existing artifact");
    await link(outPath, valOutPath);
    await assert.rejects(exportFiles(dbPath, { outPath, valOutPath }), /output_path_conflict/);
    assert.equal(await readFile(outPath, "utf8"), "existing artifact");
  });

  test(`${domain} propagates filesystem errors before first write`, async (t) => {
    const { dir, dbPath } = await fixture(t);
    const regularFile = join(dir, "file");
    await writeFile(regularFile, "preserved");
    await assert.rejects(exportFiles(dbPath, {
      outPath: join(dir, "new-dir", "train.jsonl"), manifestPath: join(regularFile, "manifest.json"),
    }), (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOTDIR");
    assert.equal(await readFile(regularFile, "utf8"), "preserved");
    assert.ok(!(await readdir(dir)).includes("new-dir"));
  });
}

test("output plan rejects Windows stream syntax in raw outputs and protected inputs", async (t) => {
  const { dir } = await fixture(t);
  const ordinary = join(dir, "ordinary.jsonl");
  for (const suffix of ["::$DATA", ":stream", ":stream:$DATA"]) {
    const stream = `${ordinary}${suffix}`;
    if (process.platform === "win32") {
      assert.throws(() => resolveAndValidateOutputPlan({ outPath: stream }), /output_path_conflict/);
      assert.throws(() => resolveAndValidateOutputPlan({ outPath: ordinary }, [stream]), /output_path_conflict/);
      const erasedStream = `${stream}/../ordinary.jsonl`;
      assert.throws(() => resolveAndValidateOutputPlan({ outPath: erasedStream }), /output_path_conflict/);
      assert.throws(() => resolveAndValidateOutputPlan({ outPath: ordinary }, [erasedStream]), /output_path_conflict/);
    } else {
      assert.equal(resolveAndValidateOutputPlan({ outPath: stream }).outPath, stream);
      await writeFile(stream, "colon filename");
      assert.equal(await readFile(stream, "utf8"), "colon filename");
    }
  }
  assert.equal(resolveAndValidateOutputPlan({ outPath: ordinary }).outPath, ordinary);
  for (const name of ["console.jsonl", "null.jsonl", "auxiliary", "COM10.txt", "LPT0", "CONSOLE", "file.DATA"]) {
    const outPath = join(dir, name);
    assert.equal(resolveAndValidateOutputPlan({ outPath }).outPath, outPath);
  }
  if (process.platform !== "win32") {
    for (const name of ["NUL", "CON.jsonl", "COM1", "LPT9.txt"]) {
      const outPath = join(dir, name);
      assert.equal(resolveAndValidateOutputPlan({ outPath }).outPath, outPath);
      await writeFile(outPath, "ordinary Unix filename");
      assert.equal(await readFile(outPath, "utf8"), "ordinary Unix filename");
    }
  }
});

test("Windows rejects reserved device targets before treating them as regular output files", async (t) => {
  if (process.platform !== "win32") { t.skip("Windows device paths"); return; }
  const { dir } = await fixture(t);
  for (const name of ["NUL", "CON", "nul.jsonl", "COM1.txt", "LPT9", "aux "]) {
    assert.throws(() => resolveAndValidateOutputPlan({ outPath: `${dir}\\${name}` }), /output_path_conflict/);
  }
});

test("Windows rejects default NTFS stream aliases before creating either export", async (t) => {
  if (process.platform !== "win32") { t.skip("NTFS stream semantics require Windows"); return; }
  const { dir, dbPath } = await fixture(t);
  const outPath = join(dir, "new.jsonl");
  const before = await readdir(dir);
  await assert.rejects(runSynthExportWorkflow({
    dbPath, outPath, valOutPath: `${outPath}::$DATA`, valRatio: 0.2,
  }), /output_path_conflict/);
  assert.deepEqual(await readdir(dir), before);
});

test("synth protects its evaluation input and companion files", async (t) => {
  const { dir, dbPath } = await fixture(t);
  const evalDbPath = join(dir, "eval.sqlite");
  await writeFile(evalDbPath, "preserved evaluation input");
  for (const outPath of [evalDbPath, `${evalDbPath}-wal`, `${evalDbPath}-shm`]) {
    await assert.rejects(runSynthExportWorkflow({ dbPath, evalDbPath, outPath }), /output_path_conflict/);
  }
  assert.equal(await readFile(evalDbPath, "utf8"), "preserved evaluation input");
});

test("synth validates timestamped final paths", async (t) => {
  const { dir, dbPath } = await fixture(t);
  const outPath = join(dir, "train.jsonl");
  const files = await readdir(dir);
  await assert.rejects(runSynthExportWorkflow({ dbPath, outPath, manifestPath: outPath, timestamp: true }), /output_path_conflict/);
  assert.deepEqual(await readdir(dir), files);
});

test("timestamped output is compared with protected input using its final name", async (t) => {
  const { dir, dbPath } = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2020, 0, 2, 3, 4, 5) });
  const evalDbPath = join(dir, "train-20200102-030405.jsonl");
  await writeFile(evalDbPath, "preserved evaluation input");
  await assert.rejects(runSynthExportWorkflow({
    dbPath, evalDbPath, outPath: join(dir, "train.jsonl"), timestamp: true,
  }), /output_path_conflict/);
  assert.equal(await readFile(evalDbPath, "utf8"), "preserved evaluation input");
});

test("reasoning rejects review=database and review=train before reading samples", async (t) => {
  const { dir, dbPath } = await fixture(t);
  const outPath = join(dir, "train.jsonl");
  const bytes = await readFile(dbPath);
  await assert.rejects(runReasoningExportWorkflow({ dbPath, reviewMdPath: dbPath }), /output_path_conflict/);
  await assert.rejects(runReasoningExportWorkflow({ dbPath, reviewMdPath: outPath, outPath }), /output_path_conflict/);
  assert.deepEqual(await readFile(dbPath), bytes);
});

test("distinct outputs retain explicit overwrite behavior", async (t) => {
  const { dir, dbPath } = await fixture(t);
  for (const domain of ["synth", "reasoning"] as const) {
    const outPath = join(dir, `${domain}-train.jsonl`);
    const valOutPath = join(dir, `${domain}-val.jsonl`);
    const manifestPath = join(dir, `${domain}-manifest.json`);
    await writeFile(outPath, "replace me");
    if (domain === "synth") {
      await runSynthExportWorkflow({ dbPath, outPath, valOutPath, valRatio: 0.2, manifestPath });
      assert.equal(await readFile(valOutPath, "utf8"), "");
    } else await runReasoningExportWorkflow({ dbPath, outPath, manifestPath });
    assert.equal(await readFile(outPath, "utf8"), "");
    assert.ok(JSON.parse(await readFile(manifestPath, "utf8")));
  }
});
