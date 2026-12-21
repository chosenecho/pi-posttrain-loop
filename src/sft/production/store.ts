import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { id, type Recipe } from "./recipe.js";

export type Message = { role: "user" | "assistant"; content: string };
export type Material = { source: string; text: string };
export type Job = Material & { key: string };
export function job(m: Material): Job {
  if (
    typeof m.source !== "string" ||
    !m.source.trim() ||
    typeof m.text !== "string" ||
    !m.text.trim()
  )
    throw Error("每条材料需要 source 和 text");
  return { source: m.source, text: m.text, key: id(m.source, m.text) };
}

export function openStore(path: string, readOnly = false) {
  if (readOnly) {
    const db = new DatabaseSync(path, { readOnly: true });
    return { store: new Store(db, true), close: () => db.close() };
  }
  mkdirSync(dirname(path), { recursive: true });
  // Process-wide writer lease for this workspace. SQLite releases it on crash.
  const lease = new DatabaseSync(path + ".lock");
  let db: DatabaseSync | undefined;
  try {
    lease.exec("BEGIN IMMEDIATE");
    db = new DatabaseSync(path);
    db.exec("PRAGMA busy_timeout = 15000;");
    const store = new Store(db);
    return {
      store,
      close() {
        try {
          store.db.close();
        } finally {
          lease.close();
        }
      },
    };
  } catch (e) {
    try {
      db?.close();
    } finally {
      lease.close();
    }
    throw e;
  }
}
export class Store {
  constructor(
    readonly db: DatabaseSync,
    readOnly = false,
  ) {
    if (readOnly) return;
    if (
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .get() &&
      !db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='batches' AND sql LIKE '%recipe TEXT%'",
        )
        .get()
    )
      throw Error("请使用独立的 SFT 生产库");
    db.exec(`
 PRAGMA foreign_keys=ON;
 CREATE TABLE IF NOT EXISTS sources(key TEXT PRIMARY KEY,source TEXT NOT NULL,text TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS batches(id INTEGER PRIMARY KEY,started TEXT DEFAULT CURRENT_TIMESTAMP,model TEXT,recipe TEXT,summary TEXT);
 CREATE TABLE IF NOT EXISTS calls(id INTEGER PRIMARY KEY,batch INTEGER REFERENCES batches,source_key TEXT REFERENCES sources,role TEXT,step TEXT,context TEXT,output TEXT,error TEXT);
 CREATE UNIQUE INDEX IF NOT EXISTS completed ON calls(step) WHERE error IS NULL AND output IS NOT NULL;
 CREATE TABLE IF NOT EXISTS questions(source_key TEXT REFERENCES sources,combo TEXT,prompt TEXT,call_id INTEGER REFERENCES calls,PRIMARY KEY(source_key,combo,prompt));
 CREATE TABLE IF NOT EXISTS outcomes(source_key TEXT REFERENCES sources,combo TEXT,prompt TEXT,plan TEXT,state TEXT,messages TEXT,batch INTEGER REFERENCES batches,PRIMARY KEY(source_key,combo,prompt,plan));
 CREATE TABLE IF NOT EXISTS usage(batch INTEGER REFERENCES batches,event TEXT);
 `);
  }
  save(m: Job) {
    this.db
      .prepare("INSERT OR IGNORE INTO sources VALUES(?,?,?)")
      .run(m.key, m.source, m.text);
  }
  start(r: Recipe, model: string) {
    return Number(
      this.db
        .prepare("INSERT INTO batches(model,recipe) VALUES(?,?)")
        .run(model, JSON.stringify(r)).lastInsertRowid,
    );
  }
  lookup(key: string) {
    return this.db
      .prepare(
        "SELECT id,output FROM calls WHERE step=? AND error IS NULL AND output IS NOT NULL",
      )
      .get(key);
  }
  outcome(
    m: Job,
    r: Recipe,
    q: string,
    state: string,
    msg: Message[],
    batch: number,
  ) {
    this.db
      .prepare("INSERT OR REPLACE INTO outcomes VALUES(?,?,?,?,?,?,?)")
      .run(
        m.key,
        r.questions,
        q,
        r.dialogue,
        state,
        JSON.stringify(msg),
        batch,
      );
  }
  result(m: Job, r: Recipe, q: string) {
    return this.db
      .prepare(
        "SELECT state,messages FROM outcomes WHERE source_key=? AND combo=? AND prompt=? AND plan=?",
      )
      .get(m.key, r.questions, q, r.dialogue);
  }
  passedDigests(materials: Job[], r: Recipe) {
    const hashes = new Set<string>();
    const rows = this.db.prepare(`
      SELECT messages FROM outcomes
      WHERE source_key IN (SELECT value FROM json_each(?))
        AND combo=? AND plan=? AND state='pass'`);
    for (const row of rows.iterate(JSON.stringify(materials.map(m => m.key)), r.questions, r.dialogue))
      hashes.add(id(String(row.messages)));
    return hashes;
  }
  list(m: Job, r: Recipe) {
    return this.db
      .prepare(
        `SELECT prompt FROM questions q WHERE source_key=? AND combo=?
          AND (? IS NULL OR EXISTS (
            SELECT 1 FROM outcomes o WHERE o.source_key=q.source_key AND o.combo=q.combo
            AND o.prompt=q.prompt AND o.plan=? AND o.state='pass'
          )) ORDER BY rowid`,
      )
      .all(m.key, r.questions, r.rejudgePlan ?? null, r.rejudgePlan ?? null)
      .map((row) => String(row.prompt));
  }
  inspect(materials: Job[], r: Recipe) {
    const calls = this.db.prepare(`
      SELECT c.id,c.batch,c.role,c.context,c.output,c.error,b.model,
        (SELECT json_group_array(json_object('name', value->>'name', 'sha256', value->>'sha256'))
         FROM json_each(b.recipe, '$.steps.' || c.role || '.skills')) AS skills
      FROM calls c JOIN batches b ON b.id=c.batch
      WHERE c.source_key=? AND json_extract(b.recipe,'$.questions')=?
        AND (c.role='question' OR json_extract(b.recipe,'$.dialogue')=?)
      ORDER BY c.id`);
    return materials.flatMap((m) =>
      calls.all(m.key, r.questions, r.dialogue).map((row) => {
        return JSON.stringify({
          ...row,
          context: JSON.parse(String(row.context)),
          source: m.source,
          sourceKey: m.key,
          skills: JSON.parse(String(row.skills)),
        });
      }),
    );
  }
  snapshot(materials: Job[], r: Recipe) {
    const samples = new Set<string>();
    const counts = {
      pass: 0,
      drop: 0,
      exhausted: 0,
      failed: 0,
      pending: 0,
    };
    let total = 0, processed = 0;
    for (const m of materials) {
      const questions = this.list(m, r);
      if (r.rejudgePlan && !questions.length) continue;
      total++;
      if (r.rejudgePlan || this.lookup(id(m.key, r.questions))) processed++;
      for (const q of questions) {
        const row = this.result(m, r, q);
        counts[String(row?.state ?? "pending") as keyof typeof counts]++;
        if (row?.state === "pass")
          samples.add(
            JSON.stringify({ messages: JSON.parse(String(row.messages)) }),
          );
      }
    }
    return {
      progress: {
        materials: total,
        processed,
        unprocessed: total - processed,
        ...counts,
        exportable: samples.size,
      },
      samples: [...samples],
    };
  }
}
