import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { runProbeCalibration } from "../src/eval/calibrate.js";
import { EvalStore } from "../src/eval/store/index.js";
import { calibrationOptions } from "./fixtures/batch-recovery-child.js";

async function crashChild(dbPath: string, callsPath: string, point: string): Promise<void> {
  await new Promise<void>((resolveExit, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", resolve("test/fixtures/batch-recovery-child.ts"), dbPath, callsPath, point], { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      try { assert.ok(signal === "SIGKILL" || code === 1, `expected forced interruption, received ${code}/${signal}`); resolveExit(); }
      catch (error) { reject(error); }
    });
  });
}

for (const point of ["bare", "score", "raw-score", "all-scores", "before-publish", "after-publish", "rollback"]) {
  test(`calibration survives process interruption at ${point}`, { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "batch-process-"));
    const dbPath = join(dir, "eval.sqlite"), callsPath = join(dir, "calls.log");
    try {
      await crashChild(dbPath, callsPath, point);
      assert.equal(await readFile(`${callsPath}.checkpoint`, "utf8"), point, "child reached the intended committed checkpoint");
      const beforeCalls = (await readFile(callsPath, "utf8")).trim().split("\n");
      if (point === "rollback") {
        const db = new DatabaseSync(dbPath);
        try { db.exec("DROP TRIGGER injected_publish_failure"); } finally { db.close(); }
      }
      const store = new EvalStore(dbPath);
      try {
        const probe = store.listProbes({ status: "accepted" })[0]!;
        const interruptedRunId = store.getLatestRun("calibrate")!.id;
        const before = store.getBatchState("calibration", probe.id);
        const batchId = (before.pending ?? before.published)!.id;
        if (point === "after-publish") {
          assert.equal(before.pending, null);
          assert.equal(before.published?.status, "completed");
          assert.equal(probe.difficulty, "easy");
        } else {
          assert.equal(before.published, null);
          assert.ok(before.pending);
          assert.equal(probe.difficulty, null, "a partial publication must roll back difficulty");
          if (point === "rollback") assert.equal(before.pending.status, "failed");
        }
        const resumed = await runProbeCalibration({ ...calibrationOptions(store, probe, callsPath), resumeCalibrationBatchId: batchId });
        assert.equal(resumed.errors, 0);
        assert.equal(store.getRun(interruptedRunId)?.status, point === "rollback" ? "failed" : "interrupted", "restart reclaims the previous process run");
        const state = store.getBatchState("calibration", probe.id);
        assert.equal(state.pending, null);
        assert.equal(state.published?.id, batchId);
        assert.equal(store.getProbe(probe.id)?.difficulty, "easy");
        const steps = store.listBatchResults(batchId);
        assert.equal(steps.filter((step) => step.stage === "bare" && step.data.bareAnswer).length, 2);
        assert.deepEqual(steps.filter((step) => step.stage === "score").map((step) => step.data.score), [90, 90]);
        const allCalls = (await readFile(callsPath, "utf8")).trim().split("\n");
        assert.deepEqual(allCalls, ["bare", "score", "bare", "score"], "each committed remote result is reused across restart");
        if (["all-scores", "before-publish", "after-publish", "rollback"].includes(point)) {
          assert.equal(beforeCalls.length, 4);
          assert.equal(resumed.totalAgentCalls, 0);
        }
        assert.equal(store.getLatestRun("calibrate")?.status, "completed");
      } finally { store.close(); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}
