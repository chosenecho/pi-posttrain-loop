import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { publishOutputFiles, verifyOutputPublication } from "../src/shared/output-publication.js";

async function fixture(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "dm-publication-"));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("publication manifests bind every output byte and reject replacement, truncation and missing files", async () => {
  await fixture(async dir => {
    const train = join(dir, "train.jsonl");
    const val = join(dir, "val.jsonl");
    const path = join(dir, "manifest.json");
    const result = await publishOutputFiles({
      files: [{ path: train, content: "训练\n" }, { path: val, content: "验证\n" }],
      manifest: { path, content: { trainSamples: 1 } },
    });
    const stored = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(stored, result);
    assert.equal(await verifyOutputPublication(stored.publication), true);
    assert.equal(result.publication.files[0]?.bytes, Buffer.byteLength("训练\n"));
    await writeFile(train, "替换\n");
    assert.equal(await verifyOutputPublication(result.publication), false);
    await writeFile(train, "训练\n");
    await writeFile(val, "");
    assert.equal(await verifyOutputPublication(result.publication), false);
    await rm(val);
    assert.equal(await verifyOutputPublication(result.publication), false);
    assert.equal((await readdir(dir)).some(name => name.endsWith(".tmp")), false);
  });
});

test("publication verifier command returns zero only for a complete matching file set", async () => {
  await fixture(async dir => {
    const train = join(dir, "train.jsonl");
    const manifest = join(dir, "manifest.json");
    await publishOutputFiles({ files: [{ path: train, content: "old\n" }], manifest: { path: manifest, content: {} } });
    const verify = () => spawnSync(process.execPath, ["--import", "tsx", "scripts/verify-output-publication.mjs", manifest], {
      cwd: join(import.meta.dirname, ".."), encoding: "utf8",
    });
    const complete = verify();
    assert.ifError(complete.error);
    assert.equal(complete.status, 0, complete.stderr);
    assert.equal(JSON.parse(complete.stdout).complete, true);
    await writeFile(train, "new\n");
    const mismatch = verify();
    assert.equal(mismatch.status, 1);
    assert.equal(JSON.parse(mismatch.stdout).complete, false);
    await writeFile(manifest, "invalid JSON");
    const invalid = verify();
    assert.equal(invalid.status, 1);
    assert.equal(JSON.parse(invalid.stderr).error, "output_publication_unverifiable");
  });
});

test("failed staging preserves all previous outputs and cleans its temporary files", async () => {
  await fixture(async dir => {
    const train = join(dir, "train.jsonl");
    const parentFile = join(dir, "not-a-directory");
    await writeFile(train, "previous\n");
    await writeFile(parentFile, "protected\n");
    await assert.rejects(publishOutputFiles({
      files: [{ path: train, content: "new\n" }, { path: join(parentFile, "val.jsonl"), content: "new\n" }],
      manifest: { path: join(dir, "manifest.json"), content: {} },
    }));
    assert.equal(await readFile(train, "utf8"), "previous\n");
    assert.equal(await readFile(parentFile, "utf8"), "protected\n");
    assert.deepEqual((await readdir(dir)).sort(), ["not-a-directory", "train.jsonl"]);
  });
});

test("partial rename never publishes a new manifest and invalidates the previous set", async () => {
  await fixture(async dir => {
    const train = join(dir, "train.jsonl");
    const val = join(dir, "val.jsonl");
    const manifest = join(dir, "manifest.json");
    const previous = await publishOutputFiles({
      files: [{ path: train, content: "old\n" }, { path: val, content: "old\n" }],
      manifest: { path: manifest, content: { version: "old" } },
    });
    const blocked = join(dir, "blocked.jsonl");
    await mkdir(blocked);
    await assert.rejects(publishOutputFiles({
      files: [{ path: train, content: "new\n" }, { path: blocked, content: "new\n" }],
      manifest: { path: manifest, content: { version: "new" } },
    }));
    assert.equal(await readFile(train, "utf8"), "new\n");
    assert.deepEqual(JSON.parse(await readFile(manifest, "utf8")), previous);
    assert.equal(await verifyOutputPublication(previous.publication), false);
    assert.equal((await readdir(dir)).some(name => name.endsWith(".tmp")), false);
  });
});

test("cancelled publication leaves outputs untouched and rejects duplicate output paths", async () => {
  await fixture(async dir => {
    const train = join(dir, "train.jsonl");
    await writeFile(train, "old\n");
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(publishOutputFiles({
      files: [{ path: train, content: "new\n" }], manifest: { content: {} }, signal: controller.signal,
    }));
    assert.equal(await readFile(train, "utf8"), "old\n");
    await assert.rejects(publishOutputFiles({
      files: [{ path: train, content: "new\n" }], manifest: { path: train, content: {} },
    }), /output_path_conflict/);
    await assert.rejects(publishOutputFiles({ files: [], manifest: { content: {} } }), /output_publication_empty/);
    assert.deepEqual(await readdir(dir), ["train.jsonl"]);
  });
});
