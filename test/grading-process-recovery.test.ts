import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { gradeEvalRun } from "../src/eval/eval-grader.js";
import { EvalStore } from "../src/eval/store/index.js";
import { gradingOptions } from "./fixtures/grading-recovery-child.js";

async function crashChild(dbPath: string, callsPath: string, point: string): Promise<void> {
  await new Promise<void>((resolveExit, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", resolve("test/fixtures/grading-recovery-child.ts"), dbPath, callsPath, point], { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      try { assert.ok(signal === "SIGKILL" || code === 1, `expected forced interruption, received ${code}/${signal}`); resolveExit(); }
      catch (error) { reject(error); }
    });
  });
}

for (const point of ["raw-score", "score", "all-scores", "before-publish", "after-publish", "rollback"]) {
  test(`grading preserves published grades and resumes after process interruption at ${point}`, { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "grading-process-"));
    const dbPath = join(dir, "eval.sqlite"), callsPath = join(dir, "calls.log");
    try {
      await crashChild(dbPath, callsPath, point);
      assert.equal(await readFile(`${callsPath}.checkpoint`, "utf8"), point, "child reached the intended persisted checkpoint");
      const beforeCalls = (await readFile(callsPath, "utf8")).trim().split("\n");
      if (point === "rollback") {
        const db = new DatabaseSync(dbPath);
        try { db.exec("DROP TRIGGER injected_grading_publish_failure"); } finally { db.close(); }
      }
      const store = new EvalStore(dbPath);
      try {
        const evalRunId = store.getLatestEvalRun()!.id;
        const before = store.getBatchState("grading", evalRunId);
        const oldBatch = store.getBatch(Number(await readFile(`${callsPath}.old-batch`, "utf8")))!;
        assert.equal(oldBatch.status, "completed");
        assert.deepEqual(store.listBatchResults(oldBatch.id).map((result) => result.data.score), [90, 90]);
        const batchId = (before.pending ?? before.published)!.id;
        if (point === "after-publish") {
          assert.equal(before.pending, null);
          assert.equal(before.published?.status, "completed");
          assert.deepEqual(store.listEvalScores(evalRunId).map((score) => [score.graderModel, score.score]), [["judge-b", 10], ["judge-b", 30]]);
        } else {
          assert.equal(before.published?.id, oldBatch.id, "old published identity remains visible until new batch is complete");
          assert.ok(before.pending);
          assert.deepEqual(store.listEvalScores(evalRunId).map((score) => [score.graderModel, score.score]), [["judge-a", 90], ["judge-a", 90]]);
          if (point === "rollback") assert.equal(before.pending.status, "failed");
        }
        const checkpoints = store.listBatchResults(batchId);
        if (point === "raw-score") {
          assert.equal(checkpoints.length, 1);
          assert.deepEqual(checkpoints[0]!.data, {});
          assert.equal(JSON.parse(checkpoints[0]!.raw!).score, 10);
        } else {
          assert.deepEqual(checkpoints.map((checkpoint) => checkpoint.data.score), point === "score" ? [10] : [10, 30]);
        }
        const resumed = await gradeEvalRun({ ...gradingOptions(store, evalRunId, callsPath), resumeGradeBatchId: batchId });
        assert.equal(resumed.errors, 0);
        assert.equal(resumed.remaining, 0);
        assert.equal(resumed.meanTurnScore, 20);
        const state = store.getBatchState("grading", evalRunId);
        assert.equal(state.pending, null);
        assert.equal(state.published?.id, batchId);
        assert.equal(state.published?.status, "completed");
        assert.deepEqual(store.listEvalScores(evalRunId).map((score) => [score.graderModel, score.score]), [["judge-b", 10], ["judge-b", 30]]);
        assert.deepEqual(store.listBatchResults(oldBatch.id).map((result) => result.data.score), [90, 90], "completed old batch remains immutable");
        const allCalls = (await readFile(callsPath, "utf8")).trim().split("\n");
        assert.deepEqual(allCalls, ["score:question 1", "score:question 2"], "valid persisted raw/parsed scores are reused after restart");
        if (["all-scores", "before-publish", "after-publish", "rollback"].includes(point)) {
          assert.equal(beforeCalls.length, 2);
          assert.equal(resumed.gradedTurns, 0);
        }
        const repeated = await gradeEvalRun({ ...gradingOptions(store, evalRunId, callsPath), resumeGradeBatchId: batchId });
        assert.equal(repeated.gradedTurns, 0);
        assert.equal((await readFile(callsPath, "utf8")).trim().split("\n").length, 2);
      } finally { store.close(); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}
