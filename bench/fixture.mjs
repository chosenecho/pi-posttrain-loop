import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DataMakerStore } from "../src/sft/store/index.ts";
import { createLogger } from "../src/engine/logger.ts";

import { beginRequest } from "../src/shared/usage.ts";

const hash = (value) => createHash("sha256").update(value).digest("hex");

export function seed(dbPath, count, size, pct) {
  const store = new DataMakerStore(dbPath);
  try {
  } finally {
    store.close();
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("BEGIN");
    const material = db.prepare("INSERT INTO materials VALUES(?,?,?,?,NULL,'fixture')");
    const question = db.prepare("INSERT INTO questions(material_id,question,created_at) VALUES(?,'fixture','fixture')");
    const prefix = "语".repeat(size);
    for (let i = 0; i < count; i++) {
      const text = prefix + i;
      material.run(i + 1, "v" + i, text, hash(text));
      if (i * 100 < count * pct) question.run(i + 1);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}
export async function replay(dir, name, impl, observe = false) {
  // Each replay gets a fresh database.
  const dbPath = join(dir, name + ".db");
  const outPath = join(dir, name + ".jsonl");
  seed(dbPath, 100, 256, 50);
  const calls = [];
  const config = {
    endpoint: { baseUrl: "http://127.0.0.1:1/v1", modelId: "fixture", apiKey: "", contextWindow: 65536 },
    maxTokens: 2048,
    timeoutMs: 1000,
    thinkingLevel: "off",
  };
  const client = {
    async execute({ roleId, systemPrompt, input, tools }) {
      if (observe) {
        const usage = { input: 1000, output: 250, cacheRead: 0, cacheWrite: 0 };
        beginRequest(roleId, "fixture", 0)?.(200, usage);
      }
      calls.push([roleId, hash(JSON.stringify([systemPrompt, input]))]);
      let text = "模拟回答";
      if (roleId === "sft.question") {
        await tools[0].execute("fixture", { video_id: input.video_id, questions: ["问题 " + input.video_id] });
        text = "saved";
      } else if (roleId === "sft.judge") text = '{"decision":"pass","issues":[],"feedback":""}';
      return { text, toolSteps: [], toolAttempts: [], durationMs: 0 };
    },
  };
  const options = {
    dbPath,
    client,
    config,
    profile: "medium",
    logger: createLogger({ level: "silent" }),
    concurrency: 1,
  };
  const start = performance.now();
  const stages = {};
  const q = await impl.runSftQuestionWorkflow({ ...options, shuffle: true, seed: 42, limit: 10 });
  stages.questions = performance.now() - start;
  assert.equal(q.savedQuestions, 10);
  const dialogue = { ...options, onlyUnjudged: true, maxTurns: 1, maxAttempts: 1 };
  const run = await impl.runSftDialogueWorkflow(dialogue);
  stages.dialogue = performance.now() - start - stages.questions;
  const again = await impl.runSftDialogueWorkflow(dialogue);
  assert.equal(again.selectedQuestions, 0);
  const report = await impl.runSftExportWorkflow({ dbPath, outPath, runIds: [run.runId], seed: 42 });
  assert.equal(report.exported, 10);
  assert.equal(calls.length, 30);
  assert.equal(hash(readFileSync(outPath)), report.outSha256);
  const ms = performance.now() - start;
  stages.resumeAndExport = ms - stages.dialogue - stages.questions;
  return {
    ms,
    stages,
    requests: hash(JSON.stringify(calls)),
    count: calls.length,
    output: report.outSha256,
    accepted: report.exported,
  };
}
