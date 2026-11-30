import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bindCandidate } from "../src/eval/candidate-client.js";
import { evaluateEvalCandidateWorkflow, makeEvalSuiteWorkflow } from "../src/eval/workflows.js";
import { EvalStore, type ProbeRubric } from "../src/eval/store/index.js";
import { DataMakerStore } from "../src/synth/store/index.js";
import { importTestSources } from "../src/eval/source-import.js";
import { calibrateWorkflowProbes } from "../src/eval/calibration-workflow.js";
import { renderInspectMarkdown } from "../src/eval/inspect.js";
import { buildEvalReport } from "../src/eval/report.js";

const rubric: ProbeRubric = { expectedBehavior: "answer", stance: "evidence", keyPoints: ["evidence"], forbidden: [], mustNotHallucinate: [], failureSignals: [] };
const grade = JSON.stringify({
  verdict: "pass", score: 80, behaviorOk: true, hallucinated: false, stance: 2,
  matchedKeyPoints: [0], forbiddenHits: [], hallucinationHits: [], failureSignalHits: [], style: 2, rationale: "fixture"
});
test("all failed predictions return unavailable diagnostics without grader configuration and CLI exits nonzero", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "grade-zero-targets-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const evalDbPath = join(dir, "eval.sqlite");
  const store = new EvalStore(evalDbPath);
  store.freezeSuite({ name: "failed-suite", sha256: "d".repeat(64), manifest: {}, items: [{
    itemKey: "failed-question", videoKey: "video", probeType: "answer", difficulty: "medium",
    messages: [{ role: "user", content: "question" }, { role: "assistant", content: "evidence" }],
    rubrics: [{ turnNo: 1, expectedBehavior: "answer", tactic: null, rubric }],
  }] });
  store.close();
  const result = await evaluateEvalCandidateWorkflow({ evalDbPath, suiteName: "failed-suite", candidate: "failed-candidate",
    modelId: "candidate-model", baseUrl: "http://127.0.0.1:0/v1", noSystemPrompt: true,
    candidateFactory: (spec) => bindCandidate(spec, async () => { throw new Error("fixture candidate outage"); }),
    environment: {}, concurrency: 1, callMaxAttempts: 1 });
  assert.equal(result.run.errorTurns, 1);
  assert.equal(result.grade.status, "unavailable");
  assert.equal(result.grade.batchId, null);
  assert.equal(result.grade.meanTurnScore, null);
  assert.equal(result.grade.graderModelId, null);
  const inspected = new EvalStore(evalDbPath, { readOnly: true });
  try { assert.equal(buildEvalReport({ evalStore: inspected, runIds: [result.run.evalRunId] }).entries[0].meanItemScore, null); }
  finally { inspected.close(); }
  const { spawnSync } = await import("node:child_process");
  const cli = spawnSync(process.execPath, ["--import", "tsx", "src/cli/index.ts", "eval", "evaluate", "--eval-db", evalDbPath,
    "--suite", "failed-suite", "--candidate", "failed-candidate", "--resume-run", String(result.run.evalRunId), "--call-attempts", "1"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 10000, env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
  });
  assert.equal(cli.status, 1, cli.stderr);
  assert.ok(cli.stdout.trim(), cli.stderr || String(cli.error));
  assert.equal(JSON.parse(cli.stdout).grade.status, "unavailable");
  assert.doesNotMatch(cli.stderr, /LLM_API_KEY|EVAL_LLM_BASE_URL/);
});

function send(response: ServerResponse, content: string) {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.write(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  response.end("data: [DONE]\n\n");
}

test("explicit grade workflow restores HTTP behavior and does not rerun candidate predictions", async (t) => {
  const requests: Array<{ body: Record<string, unknown>; auth: string | undefined }> = [];
  let failSecond = true;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push({ body: JSON.parse(Buffer.concat(chunks).toString()), auth: request.headers.authorization });
    if (requests.length === 2 && failSecond) { response.writeHead(503); response.end("fixture outage"); return; }
    send(response, grade);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/v1`;
  const dir = await mkdtemp(join(tmpdir(), "grade-batch-http-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const evalDbPath = join(dir, "eval.sqlite");
  const store = new EvalStore(evalDbPath);
  store.freezeSuite({
    name: "http-suite", sha256: "c".repeat(64), manifest: {}, items: [1, 2].map((i) => ({
      itemKey: `q${i}`, videoKey: `v${i}`, probeType: "answer", difficulty: "medium",
      messages: [{ role: "user", content: `question ${i}` }, { role: "assistant", content: "evidence" }],
      rubrics: [{ turnNo: 1, expectedBehavior: "answer", tactic: null, rubric }],
    }))
  });
  store.close();
  const environment = {
    EVAL_LLM_BASE_URL: endpoint, EVAL_LLM_API_KEY: "initial-key", EVAL_LLM_MODEL: "saved-judge",
    EVAL_LLM_THINKING_LEVEL: "off", LLM_MAX_TOKENS: "333", LLM_CONTEXT_WINDOW: "32768", EVAL_LLM_TIMEOUT_MS: "2000"
  };
  const first = await evaluateEvalCandidateWorkflow({
    evalDbPath, suiteName: "http-suite", candidate: "candidate",
    modelId: "candidate-model", baseUrl: "http://fixture.invalid/v1", noSystemPrompt: true,
    candidateFactory: (spec) => bindCandidate(spec, async () => "answer"), environment, concurrency: 1, callMaxAttempts: 1
  });
  assert.equal(first.grade.errors, 1);
  assert.equal(first.grade.remaining, 1);
  assert.equal(first.grade.meanTurnScore, null);
  failSecond = false;
  let candidateCalls = 0;
  const second = await evaluateEvalCandidateWorkflow({
    evalDbPath, suiteName: "http-suite", candidate: "candidate",
    resumeGradeBatchId: first.grade.batchId!, runCandidate: async () => { candidateCalls++; throw new Error("unexpected candidate"); },
    environment: {
      ...environment, EVAL_LLM_API_KEY: "rotated-key", EVAL_LLM_MODEL: "changed-current-model",
      EVAL_LLM_THINKING_LEVEL: "high", LLM_MAX_TOKENS: "999", LLM_CONTEXT_WINDOW: "65536", EVAL_LLM_TIMEOUT_MS: "2500"
    },
    concurrency: 1, callMaxAttempts: 1
  });
  assert.equal(candidateCalls, 0);
  assert.equal(second.grade.batchId, first.grade.batchId);
  assert.equal(second.grade.gradedTurns, 1);
  assert.equal(second.grade.skippedAlreadyGraded, 1);
  assert.equal(second.grade.meanTurnScore, 80);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].auth, "Bearer rotated-key");
  assert.equal(requests[2].body.model, "saved-judge");
  assert.equal(requests[2].body.max_tokens ?? requests[2].body.max_completion_tokens, 333);
  assert.equal(Object.hasOwn(requests[2].body, "reasoning_effort"), false);
  assert.deepEqual((requests[2].body.messages as unknown[])[0], (requests[0].body.messages as unknown[])[0]);
  const final = await evaluateEvalCandidateWorkflow({ evalDbPath, suiteName: "http-suite", candidate: "candidate", resumeGradeBatchId: first.grade.batchId!, environment: {} });
  assert.equal(final.grade.gradedTurns, 0);
  assert.equal(requests.length, 3);
  const { spawnSync } = await import("node:child_process");
  const cli = spawnSync(process.execPath, ["--import", "tsx", "src/cli/index.ts", "eval", "evaluate", "--eval-db", evalDbPath,
    "--suite", "http-suite", "--candidate", "candidate", "--resume-grade", String(first.grade.batchId)], {
    cwd: process.cwd(), encoding: "utf8", env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).grade.skippedAlreadyGraded, 2);
  assert.equal(requests.length, 3);
});

test("explicit calibration workflow reuses saved runners and skips import and build", async (t) => {
  const bodies: Array<Record<string, unknown>> = [];
  let shouldFail = true;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()); bodies.push(body);
    if (bodies.length === 4 && shouldFail) { response.writeHead(503); response.end("fixture outage"); return; }
    send(response, body.model === "saved-bare" ? "bare evidence" : grade);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/v1`;
  const dir = await mkdtemp(join(tmpdir(), "calibration-batch-http-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const evalDbPath = join(dir, "eval.sqlite"), mainDbPath = join(dir, "main.sqlite");
  const main = new DataMakerStore(mainDbPath);
  main.upsertMaterial({ videoId: "BV_HTTP", content: "source evidence" });
  main.assignVideoSplit({ videoKey: "BV_HTTP", split: "test", method: "manual" }); main.close();
  const store = new EvalStore(evalDbPath);
  let batchId: number;
  const environment = {
    LLM_BASE_URL: endpoint, LLM_API_KEY: "bare-key", LLM_MODEL: "saved-bare", LLM_THINKING_LEVEL: "off",
    EVAL_LLM_BASE_URL: endpoint, EVAL_LLM_API_KEY: "judge-key", EVAL_LLM_MODEL: "saved-judge", EVAL_LLM_THINKING_LEVEL: "off", LLM_MAX_TOKENS: "444"
  };
  try {
    await importTestSources({ evalStore: store, mainDbPath });
    const origin = store.createRun({ kind: "probe_build", config: {}, prompts: {}, skills: [] });
    const id = store.createProbe({
      runId: origin, sourceMaterialId: store.listSourceMaterials()[0].id, slotIndex: 1,
      probeType: "answer", persona: "fixture", targetTurns: 2, question: "question 1", anchor: "evidence", trap: "fixture", anchorVerified: true
    });
    for (const turnNo of [1, 2]) store.saveProbeTurn({ probeId: id, turnNo, expectedBehavior: "answer", userContent: `question ${turnNo}`, referenceAnswer: "evidence", rubric });
    store.setProbeStatus(id, "accepted"); store.finishRun(origin, "completed");
    const first = await calibrateWorkflowProbes(store, [store.getProbe(id)!], { environment, concurrency: 1, callMaxAttempts: 1 });
    assert.equal(first.remaining, 1); batchId = first.batches[0].batchId;
  } finally { store.close(); }
  shouldFail = false;
  const resumed = await makeEvalSuiteWorkflow({
    evalDbPath, mainDbPath, noFreeze: true, resumeCalibrationBatchId: batchId!,
    environment: { ...environment, LLM_MODEL: "current-bare", EVAL_LLM_MODEL: "current-judge", LLM_THINKING_LEVEL: "high", EVAL_LLM_THINKING_LEVEL: "high", LLM_MAX_TOKENS: "999" },
    runRole: async () => { throw new Error("unexpected build"); }, concurrency: 1, callMaxAttempts: 1
  });
  assert.ok("skipped" in resumed.import && resumed.import.skipped);
  assert.ok("skipped" in resumed.build && resumed.build.skipped);
  assert.ok(!("skipped" in resumed.calibrate));
  assert.equal(resumed.calibrate.remaining, 0);
  assert.equal(resumed.calibrate.batches[0].batchId, batchId!);
  assert.equal(bodies.length, 5, "only unfinished score repeats, bare and prior scored turn stay cached");
  assert.equal(bodies[4].model, "saved-judge");
  assert.equal(bodies[4].max_tokens ?? bodies[4].max_completion_tokens, 444);
  assert.equal(Object.hasOwn(bodies[4], "reasoning_effort"), false);
  assert.equal(resumed.exitCode, 0);
  const { spawnSync } = await import("node:child_process");
  const cli = spawnSync(process.execPath, ["--import", "tsx", "src/cli/index.ts", "eval", "make", "--eval-db", evalDbPath,
    "--main-db", mainDbPath, "--no-freeze", "--resume-calibration", String(batchId!)], {
    cwd: process.cwd(), encoding: "utf8", env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).calibrate.totalAgentCalls, 0);
  assert.equal(bodies.length, 5);
  const inspected = new EvalStore(evalDbPath, { readOnly: true });
  try {
    const probes = inspected.listProbes({ status: "accepted" });
    const markdown = renderInspectMarkdown(inspected, undefined, probes, probes.length);
    assert.match(markdown, /verified/);
    assert.match(markdown, /裸答得分 80/);
    assert.equal(inspected.listCalibrationsForProbe(probes[0].id)[0].bareAnswer, "bare evidence");
    assert.match(markdown, new RegExp(`已发布批次.*#${batchId!}`));
  } finally { inspected.close(); }
  const writable = new EvalStore(evalDbPath);
  let abandonedId: number;
  try {
    const failed = await calibrateWorkflowProbes(writable, writable.listProbes({ status: "accepted" }), {
      recalibrate: true, bareModel: "replacement-bare", graderModel: "replacement-judge",
      runBareModel: async () => "replacement", runGrader: async () => { throw new Error("fixture outage"); },
      environment: {}, concurrency: 1, callMaxAttempts: 1,
    });
    abandonedId = failed.batches[0].batchId;
    assert.equal(failed.errors, 1);
  } finally { writable.close(); }
  const abandoned = await makeEvalSuiteWorkflow({ evalDbPath, mainDbPath, noFreeze: true,
    abandonCalibrationBatchId: abandonedId!, environment: {}, concurrency: 1, callMaxAttempts: 1 });
  assert.ok(!("skipped" in abandoned.calibrate));
  assert.equal(abandoned.calibrate.skippedExisting, 1);
  assert.equal(abandoned.calibrate.totalAgentCalls, 0);
  assert.equal(bodies.length, 5);
  const verified = new EvalStore(evalDbPath, { readOnly: true });
  try {
    assert.equal(verified.getBatch(abandonedId!)!.status, "abandoned");
    assert.equal(verified.getBatchState("calibration", verified.listProbes()[0].id).published!.id, batchId!);
  } finally { verified.close(); }
});
