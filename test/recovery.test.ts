import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { linkSync, readdirSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import test from "node:test";
import fc from "fast-check";
import { TaskSession } from "../src/shared/task-store.js";
import { DataMakerStore } from "../src/sft/store/index.js";
import { publishOutputFiles, verifyOutputPublication } from "../src/shared/output-publication.js";
import { protectedDatabaseFiles, resolveAndValidateOutputPlan } from "../src/shared/output-plan.js";
import { createRequestPacer } from "../src/shared/concurrency.js";
import { createDpoJudgeClient } from "../src/dpo/assets.js";
import { resolveDpoSamplerEndpoint } from "../src/dpo/sampler.js";
import { resolveApiEndpoint } from "../src/shared/api-config.js";
import { cotJudgeRole, cotWriterRole } from "../src/cot/roles.js";
import { partitionClustersByHoldout } from "../src/cpt/holdout.js";
import { executeLedger } from "../src/textbook/ledger.js";

const extended = !!process.env.EXTENDED_PROPERTIES;
fc.configureGlobal({ seed: Number(process.env.PROPERTY_SEED ?? 314159), numRuns: extended ? 250 : 25 });

test("9899505: nested rollback, competing writers and lost ownership preserve committed values", () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom("commit", "fail", "nested", "compete", "thenable"), { minLength: 1, maxLength: 30 }),
      (ops) => {
        const db = new DatabaseSync(":memory:");
        try {
          db.exec("CREATE TABLE n(x); INSERT INTO n VALUES(0)");
          const owner = new TaskSession(db, "sft");
          let expected = 0;
          const inc = () => db.exec("UPDATE n SET x=x+1");
          try {
            for (const op of ops) {
              if (op === "commit") {
                owner.mutate(inc);
                expected++;
              }
              if (op === "fail")
                assert.throws(
                  () =>
                    owner.mutate(() => {
                      inc();
                      throw Error("failure");
                    }),
                  /failure/,
                );
              if (op === "nested") {
                owner.mutate(() => {
                  inc();
                  assert.throws(
                    () =>
                      owner.mutate(() => {
                        inc();
                        throw Error("inner");
                      }),
                    /inner/,
                  );
                });
                expected++;
              }
              if (op === "compete") assert.throws(() => new TaskSession(db, "other"), /database_busy/);
              if (op === "thenable")
                assert.throws(
                  () =>
                    owner.mutate(() => {
                      inc();
                      return Promise.resolve();
                    }),
                  /async_transaction/,
                );
              assert.equal(db.prepare("SELECT x FROM n").get()!.x, expected);
            }
            db.exec("UPDATE runtime_task_lock SET owner_token='successor'");
            assert.throws(() => owner.mutate(inc), /database_owner_lost/);
            assert.equal(db.prepare("SELECT x FROM n").get()!.x, expected);
            assert.throws(() => owner.release(), /database_owner_lost/);
            assert.equal(db.prepare("SELECT owner_token FROM runtime_task_lock").get()!.owner_token, "successor");
          } finally {
            owner.release();
          }
        } finally {
          db.close();
        }
      },
    ),
  );
});

test("6789127 / 5806478: a mixed generation fails verification, restoring the previous bytes succeeds", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ppl-publish-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = join(dir, "manifest.json");
  const db = join(dir, "db");
  writeFileSync(db, "db");
  const alias = join(dir, "alias");
  linkSync(db, alias);
  for (const path of [...protectedDatabaseFiles(db), alias, join(dir, "sub", "..", "db")]) {
    assert.throws(() => resolveAndValidateOutputPlan({ path }, protectedDatabaseFiles(db)), /output_path_conflict/);
  }
  await fc.assert(
    fc.asyncProperty(fc.string({ minLength: 1 }), fc.integer({ min: 0, max: 1 }), async (content, index) => {
      const files = [0, 1].map((i) => ({ path: join(dir, "file" + i), content: content + i }));
      await publishOutputFiles({ files, manifest: { path: manifest, content: {} } });
      const { publication } = JSON.parse(readFileSync(manifest, "utf8"));
      assert.equal(await verifyOutputPublication(publication), true);
      const file = files[index];
      writeFileSync(file.path, content + (1 - index));
      assert.equal(await verifyOutputPublication(publication), false);
      writeFileSync(file.path, "");
      assert.equal(await verifyOutputPublication(publication), false);
      rmSync(file.path);
      assert.equal(await verifyOutputPublication(publication), false);
      writeFileSync(file.path, file.content);
      assert.equal(await verifyOutputPublication(publication), true);
    }),
    { numRuns: extended ? 35 : 4 },
  );
  const check = () =>
    spawnSync(process.execPath, ["--import", "tsx", "scripts/verify-output-publication.mjs", manifest], {
      encoding: "utf8",
    });
  assert.equal(check().status, 0);
  writeFileSync(join(dir, "file0"), "");
  assert.equal(check().status, 1);
});

test("6789127: faults around each rename cannot certify mixed generations", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ppl-rename-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = join(dir, "manifest.json");
  const publish = (version: string) =>
    publishOutputFiles({
      files: ["a", "b"].map((name) => ({ path: join(dir, name), content: version + name })),
      manifest: { path: manifest, content: { version } },
    });
  const rename = fsPromises.rename;
  let calls = 0;
  let cut = -1;
  fsPromises.rename = async (from, to) => {
    if (calls++ === cut) throw Error("interrupted");
    await rename(from, to);
    if (calls++ === cut) throw Error("interrupted");
  };
  syncBuiltinESMExports();
  try {
    for (let step = 0; step < 6; step++) {
      cut = -1;
      await publish("old");
      calls = 0;
      cut = step;
      await assert.rejects(publish("new"), /interrupted/);
      const saved = JSON.parse(readFileSync(manifest, "utf8"));
      assert.equal(saved.version, step === 5 ? "new" : "old");
      assert.equal(await verifyOutputPublication(saved.publication), step === 0 || step === 5);
      assert.deepEqual(readdirSync(dir).sort(), ["a", "b", "manifest.json"]);
    }
  } finally {
    fsPromises.rename = rename;
    syncBuiltinESMExports();
  }
});

test("85c0b7f: cooldown and cancellation preserve spacing and surviving FIFO slots", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1 });
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.boolean(), { minLength: 1, maxLength: 12 }),
      fc.integer({ min: 1, max: 12 }),
      fc.integer({ min: 1, max: 30 }),
      async (cancel, gap, cooldown) => {
        const pacer = createRequestPacer({ now: Date.now });
        await pacer.acquire(gap);
        const start = Date.now();
        const seen: number[] = [];
        const pending = cancel.map((skip, i) => {
          const c = new AbortController();
          const result = pacer.acquire(gap, c.signal).then(
            () => seen.push(i),
            () => {
              assert.ok(skip);
            },
          );
          if (skip) c.abort();
          return result;
        });
        pacer.cooldown(cooldown);
        const wanted = cancel.flatMap((skip, i) => (skip ? [] : [i]));
        for (const [i] of wanted.entries()) {
          t.mock.timers.tick((i === 0 ? Math.max(gap, cooldown) : gap) - 1);
          await Promise.resolve();
          await Promise.resolve();
          assert.equal(seen.length, i);
          t.mock.timers.tick(1);
          await Promise.resolve();
          await Promise.resolve();
          assert.equal(Date.now() - start, Math.max(gap, cooldown) + gap * i);
          assert.deepEqual(seen, wanted.slice(0, i + 1));
        }
        await Promise.all(pending);
      },
    ),
  );
});

test("6f6ccb5: fallback credentials require the same normalized origin and path", () => {
  fc.assert(
    fc.property(fc.uuid(), (id) => {
      const baseUrl = "https://example.invalid/" + id;
      const opts = {
        baseUrl,
        baseUrlLabel: "URL",
        apiKeyLabel: "Key",
        fallbacks: [{ baseUrl: baseUrl + "/", apiKey: "fixture" }],
      };
      assert.equal(resolveApiEndpoint(opts).apiKey, "fixture");
      const env = {
        DPO_JUDGE_MODEL: "mock",
        DPO_JUDGE_BASE_URL: baseUrl,
        DPO_JUDGE_API_KEY: "judge",
        CANDIDATE_LLM_BASE_URL: baseUrl,
        CANDIDATE_LLM_API_KEY: "candidate",
      };
      assert.equal(resolveDpoSamplerEndpoint({ baseUrl: baseUrl + "/", env }).apiKey, "candidate");
      assert.equal(createDpoJudgeClient({ baseUrl, env }).config.endpoint.apiKey, "judge");
      for (const other of [
        baseUrl + "/child",
        baseUrl.replace("https:", "http:"),
        baseUrl.replace("example.", "other."),
      ]) {
        assert.throws(() => resolveApiEndpoint({ ...opts, baseUrl: other }), /Key/);
        assert.throws(() => resolveDpoSamplerEndpoint({ baseUrl: other, env }), /密钥/);
        assert.throws(() => createDpoJudgeClient({ baseUrl: other, env }), /密钥/);
        assert.equal(resolveDpoSamplerEndpoint({ baseUrl: other, apiKey: "explicit", env }).apiKey, "explicit");
      }
    }),
  );
});

test("source-blind CoT, order-independent holdout and host unit dependencies", () => {
  fc.assert(
    fc.property(fc.string(), fc.array(fc.uuid()), fc.integer({ min: 1, max: 10000 }), (material, ids, n) => {
      const ctx = {
        question: "q",
        answer: "a",
        history: [],
        reasoning: "r",
        metrics: {
          charCount: 1,
          answerCharCount: 1,
          lengthRatio: 1,
          maxVerbatimRun: 0,
          maxVerbatimSnippet: "",
          leakHits: [],
          formatHits: [],
        },
      };
      const injected = { ...ctx, material, sourceText: material, transcript: material };
      for (const role of [cotWriterRole, cotJudgeRole]) assert.deepEqual(role.toPayload(injected), role.toPayload(ctx));
      const partition = partitionClustersByHoldout(ids);
      assert.deepEqual(partitionClustersByHoldout([...ids, ...ids].reverse()), partition);
      assert.equal(partition.trainClusters.size + partition.heldoutClusters.size, new Set(ids).size);
      for (const id of ids) assert.notEqual(partition.trainClusters.has(id), partition.heldoutClusters.has(id));
      const entry = { id: "p", unit: "Pa", displayUnit: "kPa", decimals: 3, expression: String(n) };
      const [p, double] = executeLedger({ entries: [entry, { ...entry, id: "double", expression: "2 * @p" }] });
      assert.equal(p.text, (n / 1000).toFixed(3) + " kPa");
      assert.equal(double.value, 2 * n);
      assert.throws(() => executeLedger({ entries: [{ ...entry, expression: "@missing" }] }));
    }),
  );
});

test("96f0d6d: directory errors match native read-only SQLite on this platform", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ppl-directory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const capture = (open: () => { close(): void }) => {
    let handle;
    try {
      handle = open();
    } catch (error) {
      return (error as NodeJS.ErrnoException).code;
    } finally {
      handle?.close();
    }
    return undefined;
  };
  const expected = capture(() => new DatabaseSync(dir, { readOnly: true }));
  assert.ok(expected);
  assert.equal(
    capture(() => new DataMakerStore(dir, { readOnly: true })),
    expected,
  );
});

test("interrupted WAL writer, consistent backup, old schema upgrade, recovery and switchback", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ppl-recover-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = join(dir, "original.db"),
    saved = join(dir, "saved.db"),
    candidate = join(dir, "candidate.db");
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
    import { DataMakerStore } from "./src/sft/store/index.ts";
    const store=new DataMakerStore(process.argv[1]);
    store.upsertMaterial({videoId:"a",content:"committed"});
    store.createRun({kind:"question_generation",maxAttempts:1,config:{},prompts:{},skills:[],exportPolicy:{}});
    store.transaction(()=>{store.upsertMaterial({videoId:"b",content:"uncommitted"});process.exit(23)});
  `,
      original,
    ],
    { encoding: "utf8" },
  );
  assert.equal(child.status, 23, child.stderr);
  const old = new DatabaseSync(original);
  try {
    old.exec("ALTER TABLE runs DROP COLUMN owner_token");
    await backup(old, saved);
  } finally {
    old.close();
  }
  copyFileSync(saved, candidate);
  for (let i = 0; i < 3; i++) {
    const store = new DataMakerStore(candidate);
    try {
      assert.equal(store.markInterruptedRuns().runs, i === 0 ? 1 : 0);
      assert.equal(store.listMaterials().length, 1);
      assert.equal(store.checkIntegrity().ok, true);
    } finally {
      store.close();
    }
  }
  const restored = new DatabaseSync(saved, { readOnly: true });
  try {
    assert.equal(restored.prepare("SELECT status FROM runs").get()!.status, "running");
    assert.equal(restored.prepare("SELECT count(*) n FROM materials").get()!.n, 1);
    assert.equal(restored.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.deepEqual(restored.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    restored.close();
  }
});
