import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { runProbeCalibration, type RunProbeCalibrationOptions } from "../../src/eval/calibrate.js";
import { EvalStore, type ProbeRecord, type ProbeRubric } from "../../src/eval/store/index.js";
import { storeConnection } from "./store-connection.js";

export function calibrationOptions(store: EvalStore, probe: ProbeRecord, callsPath: string): RunProbeCalibrationOptions {
  return {
    evalStore: store, probes: [probe], prompts: { bareAnswer: "bare", evalGrader: "grade" }, skills: [],
    bareModelId: "bare", graderModelId: "judge", callMaxAttempts: 1, callRetryDelayMs: 0,
    runBareModel: async () => { appendFileSync(callsPath, "bare\n"); return "结构决定位置"; },
    runGrader: async () => { appendFileSync(callsPath, "score\n"); return JSON.stringify({ behaviorOk: true, score: 90, hallucinated: false }); },
  };
}

function seed(store: EvalStore): ProbeRecord {
  const rubric: ProbeRubric = { expectedBehavior: "answer", stance: "结构决定位置", keyPoints: ["结构"], forbidden: [], mustNotHallucinate: [], failureSignals: [] };
  const source = store.insertSourceMaterial({ videoId: "BV_PROCESS", content: "结构决定位置", splitSnapshot: "test" }).record;
  const runId = store.createRun({ kind: "probe_build", config: {}, prompts: {}, skills: [] });
  const id = store.createProbe({ runId, sourceMaterialId: source.id, slotIndex: 1, probeType: "answer", persona: "学生", targetTurns: 2, question: "结构？", anchor: "结构", trap: "泛化", anchorVerified: true });
  for (const turnNo of [1, 2]) store.saveProbeTurn({ probeId: id, turnNo, expectedBehavior: "answer", userContent: `结构${turnNo}？`, referenceAnswer: "结构决定位置", rubric, attempts: 1 });
  store.setProbeStatus(id, "accepted");
  store.finishRun(runId, "completed");
  return store.getProbe(id)!;
}

async function main(): Promise<void> {
  const [dbPath, callsPath, point] = process.argv.slice(2);
  assert.ok(dbPath && callsPath && point);
  const interrupt = (): never => {
    writeFileSync(`${callsPath}.checkpoint`, point);
    process.kill(process.pid, "SIGKILL");
    throw new Error("SIGKILL unexpectedly returned");
  };
  // Instrument the public persistence seam; interruption happens after its transaction commits.
  class InterruptingStore extends EvalStore {
    override saveBatchResult(input: Parameters<EvalStore["saveBatchResult"]>[0]): void {
      super.saveBatchResult(input);
      const parsedScore = input.stage === "score" && typeof input.data.score === "number";
      if ((point === "bare" && input.targetId === 1 && input.stage === "bare" && input.data.bareAnswer) ||
          (point === "score" && input.targetId === 1 && parsedScore) ||
          (point === "raw-score" && input.targetId === 1 && input.stage === "score" && !parsedScore) ||
          (point === "all-scores" && input.targetId === 2 && parsedScore)) interrupt();
    }
    override publishBatch(id: number, options: Parameters<EvalStore["publishBatch"]>[1] = {}): void {
      if (point === "before-publish") interrupt();
      super.publishBatch(id, options);
      if (point === "after-publish") interrupt();
    }
  }
  const store = new InterruptingStore(dbPath);
  const probe = seed(store);
  if (point === "rollback") {
    storeConnection(store).exec("CREATE TRIGGER injected_publish_failure BEFORE UPDATE OF difficulty ON probes BEGIN SELECT RAISE(ABORT, 'injected_publish_failure'); END");
  }
  const summary = await runProbeCalibration(calibrationOptions(store, probe, callsPath));
  assert.equal(point, "rollback", "the configured interruption must have been reached");
  assert.equal(summary.errors, 1);
  assert.equal(store.getBatchState("calibration", probe.id).published, null);
  assert.equal(store.getProbe(probe.id)?.difficulty, null);
  interrupt();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
