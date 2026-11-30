import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bindCandidate } from "../../src/eval/candidate-client.js";
import { gradeEvalRun, type GradeEvalRunOptions } from "../../src/eval/eval-grader.js";
import { runSuiteEvaluation } from "../../src/eval/eval-runner.js";
import { EvalStore, type ProbeRubric } from "../../src/eval/store/index.js";
import { storeConnection } from "./store-connection.js";

function judgement(score: number): string {
  return JSON.stringify({ behaviorOk: true, score, hallucinated: false });
}

export function gradingOptions(store: EvalStore, evalRunId: number, callsPath: string): GradeEvalRunOptions {
  return {
    evalStore: store, evalRunId, graderModelId: "judge-b", graderPrompt: "judge b",
    concurrency: 1, callMaxAttempts: 1, callRetryDelayMs: 0,
    runGrader: async ({ input }) => {
      appendFileSync(callsPath, `score:${input.question}\n`);
      return judgement(input.question === "question 1" ? 10 : 30);
    },
  };
}

async function seed(store: EvalStore): Promise<number> {
  const rubric: ProbeRubric = {
    expectedBehavior: "answer", stance: "state the evidence", keyPoints: ["evidence"],
    forbidden: [], mustNotHallucinate: [], failureSignals: [],
  };
  store.freezeSuite({ name: "grading-recovery", sha256: "c".repeat(64), manifest: {}, items: [1, 2].map((i) => ({
    itemKey: `q${i}`, videoKey: `v${i}`, probeType: "answer" as const, difficulty: "medium" as const,
    messages: [{ role: "user" as const, content: `question ${i}` }, { role: "assistant" as const, content: "evidence" }],
    rubrics: [{ turnNo: 1, expectedBehavior: "answer" as const, tactic: null, rubric }],
  })) });
  const summary = await runSuiteEvaluation({
    evalStore: store, suiteName: "grading-recovery", candidate: "candidate", modelId: "candidate-model",
    baseUrl: "http://fixture.invalid/v1", concurrency: 1, callMaxAttempts: 1,
    candidateFactory: (spec) => bindCandidate(spec, async () => "candidate answer"),
  });
  await gradeEvalRun({
    evalStore: store, evalRunId: summary.evalRunId, graderModelId: "judge-a", graderPrompt: "judge a",
    runGrader: async () => judgement(90), concurrency: 1, callMaxAttempts: 1,
  });
  return summary.evalRunId;
}

async function main(): Promise<void> {
  const [dbPath, callsPath, point] = process.argv.slice(2);
  assert.ok(dbPath && callsPath && point);
  const interrupt = (): never => {
    writeFileSync(`${callsPath}.checkpoint`, point);
    process.kill(process.pid, "SIGKILL");
    throw new Error("SIGKILL unexpectedly returned");
  };
  // Inject process failure through public persistence boundaries after each transaction commits.
  class InterruptingStore extends EvalStore {
    armed = false;
    override saveBatchResult(input: Parameters<EvalStore["saveBatchResult"]>[0]): void {
      super.saveBatchResult(input);
      if (!this.armed) return;
      const parsedScore = input.stage === "score" && typeof input.data.score === "number";
      if ((point === "raw-score" && input.targetId === 1 && input.stage === "score" && !parsedScore) ||
          (point === "score" && input.targetId === 1 && parsedScore) ||
          (point === "all-scores" && input.targetId === 2 && parsedScore)) interrupt();
    }
    override publishBatch(id: number, options: Parameters<EvalStore["publishBatch"]>[1] = {}): void {
      if (this.armed && point === "before-publish") interrupt();
      super.publishBatch(id, options);
      if (this.armed && point === "after-publish") interrupt();
    }
  }
  const store = new InterruptingStore(dbPath);
  const evalRunId = await seed(store);
  assert.deepEqual(store.listEvalScores(evalRunId).map((score) => score.score), [90, 90]);
  writeFileSync(`${callsPath}.old-batch`, String(store.getBatchState("grading", evalRunId).published!.id));
  store.armed = true;
  if (point === "rollback") {
    storeConnection(store).exec(`CREATE TRIGGER injected_grading_publish_failure
      BEFORE UPDATE OF published_id ON evaluation_batch_state
      WHEN NEW.kind='grading'
      BEGIN SELECT RAISE(ABORT, 'injected_grading_publish_failure'); END`);
    await assert.rejects(gradeEvalRun({ ...gradingOptions(store, evalRunId, callsPath), regrade: true }), /injected_grading_publish_failure/);
    assert.deepEqual(store.listEvalScores(evalRunId).map((score) => [score.graderModel, score.score]), [["judge-a", 90], ["judge-a", 90]]);
    interrupt();
  }
  await gradeEvalRun({ ...gradingOptions(store, evalRunId, callsPath), regrade: true });
  throw new Error(`configured interruption not reached: ${point}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
