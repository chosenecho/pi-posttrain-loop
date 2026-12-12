import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { DataMakerStore } from "../src/sft/store/index.ts";
import { queryProcessedVideoIndex } from "../src/sft/question-gen.ts";
import { createSeededRng, shuffleInPlace, sha256Hex } from "../src/shared/utils.ts";
import { storeConnection } from "../test/fixtures/store-connection.ts";
import { DataMakerStore as OriginalStore } from "../output/bench/baseline/src/sft/store/index.ts";
import { queryProcessedVideoIndex as originalIndex } from "../output/bench/baseline/src/sft/question-gen.ts";

const cases = [];
for (const [n, length, pct] of [
  [1000, 20000, 0],
  [10000, 64, 50],
  [10000, 64, 99],
]) {
  const stores = [new OriginalStore(":memory:"), new DataMakerStore(":memory:")];
  try {
    for (const store of stores) {
      const db = storeConnection(store);
      db.exec("BEGIN");
      db.exec(`INSERT INTO runs(id,kind,status,started_at,max_attempts,config_json,prompts_json,skills_json,export_policy_json)
               VALUES(1,'question_generation','completed','t',1,'{"profile":"medium"}','{}','[]','{}')`);
      const insert = db.prepare("INSERT INTO materials VALUES(?,?,?,?,NULL,'fixture')");
      const q = db.prepare(
        "INSERT INTO questions(material_id,question,generation_run_id,created_at) VALUES(?,'q',1,'t')",
      );
      for (let i = 0; i < n; i++) {
        const text = "文".repeat(length) + i;
        insert.run(i + 1, "v" + i, text, sha256Hex(text));
        if (i * 100 < n * pct) q.run(i + 1);
      }
      db.exec("COMMIT");
    }
    const [old, store] = stores;
    for (const shuffle of [false, true]) {
      const take = (rows) => {
        if (shuffle) shuffleInPlace(rows, createSeededRng(42));
        return rows.slice(0, 10);
      };
      const variants = {
        original: () => {
          const rows = old.listMaterials();
          const seen = originalIndex(old, "medium").processedSha256s;
          return take(rows.filter((r) => !seen.has(r.sha256)));
        },
        metadata: () => {
          const rows = store.materialKeys();
          const seen = queryProcessedVideoIndex(store, "medium").processedSha256s;
          return store.readSelected(take(rows.filter((r) => !seen.has(r.sha256))).map((r) => r.id));
        },
        sql: () => store.readSelected(take(store.materialKeys("medium", shuffle ? undefined : 10)).map((r) => r.id)),
      };
      const times = { original: [], metadata: [], sql: [] };
      let reference;
      for (let i = 0; i < 9; i++) {
        const order = Object.entries(variants);
        for (const [name, select] of i % 2 ? order.reverse() : order) {
          const start = performance.now();
          const rows = select();
          const ms = performance.now() - start;
          const values = rows.map((r) => [r.id, r.video_id ?? r.videoId, sha256Hex(r.content)]);
          reference ??= values;
          assert.equal(rows.length, 10);
          assert.deepEqual(values, reference);
          if (i >= 2) times[name].push(ms);
        }
      }
      const median = Object.fromEntries(
        Object.entries(times).map(([k, values]) => [k, values.toSorted((a, b) => a - b)[3]]),
      );
      console.log(n, length, pct, shuffle, median);
      cases.push({ n, length, pct, shuffle, median, times, reference });
    }
  } finally {
    for (const store of stores) store.close();
  }
}
mkdirSync("output/bench", { recursive: true });
writeFileSync("output/bench/selection.json", JSON.stringify(cases, null, 2));
