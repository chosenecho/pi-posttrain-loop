// Each isolated copy must first pass the exact same selected test without the fault.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const faults = [
  [
    "slots",
    "eval/store/index",
    "if (plan.planComplete) return;",
    "if (plan.planComplete) return this.buildPlans.updateBuildCheckpoint(this.buildPlans.listBuildSlots(plan.id)[0].id,input.executionRunId,{version:1,stage:'critic',roundNo:1,turnNo:1,attempt:1});",
    "eval-recovery",
    "build slots",
  ],
  ["partial", "eval/store/batch-repo", "this.assertComplete(batch);", "", "eval-recovery", "calibration publishes"],
  [
    "spec",
    "eval/store/batch-repo",
    "expected.specHash !== undefined",
    "false",
    "eval-recovery",
    "calibration publishes",
  ],
  ["alias", "shared/output-plan", "a.ino !== undefined", "false", "recovery", "mixed generation"],
  ["parts", "ingest/cluster", "uf.union(anchor, indices[k]!);", "", "properties", "multi-part"],
  ["mode", "sft/export-policy", "run.config?.mode === undefined", "true", "properties", "training eligibility"],
  [
    "manifest",
    "shared/output-publication",
    "for (const file of staged)",
    "for (const file of staged.reverse())",
    "recovery",
    "faults around each rename",
  ],
  [
    "lastTier",
    "cot/export",
    "inferThinkTier(countContentChars(finalTurn.answer))",
    "inferThinkTier(countContentChars(dialogue[0].answer))",
    "contracts",
    "complete dialogues",
  ],
  ["missingTrace", "cot/export", "missingTraceCount > 0", "false", "contracts", "complete dialogues"],
  [
    "thought",
    "cot/export",
    'const TOOL_THOUGHT_POLICY = "omit"',
    'const TOOL_THOUGHT_POLICY = "native"',
    "contracts",
    "complete dialogues",
  ],
  ["allowance", "shared/call-budget", "claimed >= limit", "claimed > limit", "contracts", "shared tool budget"],
  [
    "drain",
    "shared/concurrency",
    "await Promise.allSettled(Array.from({ length: workerCount }",
    "await Promise.race(Array.from({ length: workerCount }",
    "contracts",
    "cancellation drains",
  ],
  [
    "evalSettings",
    "eval/batch-spec",
    "env.EVAL_LLM_TIMEOUT_MS ?? env.LLM_TIMEOUT_MS",
    "env.LLM_TIMEOUT_MS",
    "contracts",
    "evaluation settings",
  ],
  [
    "common",
    "eval/report",
    "targetMetrics.meanItemScore - baseMetrics.meanItemScore",
    "targetMetrics.meanItemScore - base.meanItemScore",
    "eval-recovery",
    "resume skips committed",
  ],
  ["kind", "sft/export-policy", 'run.kind === "answer_judge"', "true", "properties", "training eligibility"],
  ["interrupted", "sft/export-policy", 'run.status === "interrupted"', "false", "properties", "training eligibility"],
  [
    "training",
    "sft/export-policy",
    "run.exportPolicy.training_enabled === true",
    "true",
    "properties",
    "training eligibility",
  ],
  ["import", "sft/export-policy", "!run.importKey", "true", "properties", "training eligibility"],
  ["split", "sft/export-policy", 'run.exportPolicy.split === "train"', "true", "properties", "training eligibility"],
  [
    "owner",
    "shared/task-store",
    "this.depth === 1 && !this.db.prepare",
    "false && !this.db.prepare",
    "recovery",
    "nested rollback",
  ],
  [
    "integrity",
    "shared/output-publication",
    'hash.digest("hex") === file.sha256',
    "true",
    "recovery",
    "mixed generation",
  ],
  ["fallback", "shared/api-config", "donorBaseUrl === baseUrl", "true", "recovery", "fallback credentials"],
  [
    "privacy",
    "shared/public-error",
    "return new PublicError(safe.code, { httpStatus: safe.httpStatus, stopReason: safe.stopReason }).message;",
    "return safe.message;",
    "usage",
    "public diagnostics",
  ],
  [
    "cooldown",
    "shared/concurrency",
    "Math.max(gapTarget, cooldownUntil)",
    "gapTarget",
    "recovery",
    "cooldown and cancellation",
  ],
  [
    "blind",
    "cot/roles",
    "question: ctx.question,",
    "question: ctx.question, material:ctx.material,",
    "recovery",
    "source-blind CoT",
  ],
  [
    "resume",
    "eval/eval-runner",
    "if (existingAnswer !== undefined)",
    "if (false)",
    "eval-recovery",
    "resume skips committed",
  ],
  [
    "scores",
    "eval/eval-grader",
    "!existingScoredPredIds.has(pred.id)",
    "true",
    "eval-recovery",
    "resume skips committed",
  ],
];
mkdirSync("output/bench", { recursive: true });
const dir = mkdtempSync("output/bench/mutants-");
const results = [];
try {
  for (const folder of ["src", "test"]) cpSync(folder, join(dir, folder), { recursive: true });
  const controls = new Set();
  for (const [id, file, original, mutated, suite, pattern] of faults) {
    const path = join(dir, "src", file + ".ts");
    const code = readFileSync(path, "utf8");
    if (!code.includes(original)) throw Error("Stale mutation: " + id);
    const run = () =>
      spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--test",
          "--test-reporter=spec",
          "--test-name-pattern",
          pattern,
          join(dir, "test", suite + ".test.ts"),
        ],
        { encoding: "utf8", timeout: 180000 },
      );
    if (!controls.has(pattern)) {
      const control = run();
      if (control.status !== 0 || !control.stdout.includes(pattern))
        throw Error("Control failed: " + id + " " + control.stdout + control.stderr);
      controls.add(pattern);
    }
    writeFileSync(path, code.replace(original, mutated));
    const trial = run();
    writeFileSync(path, code);
    const output = trial.stdout + trial.stderr;
    const detected =
      trial.status === 1 && output.includes(pattern) && /AssertionError|Property failed after/.test(output);
    results.push({ id, suite, pattern, detected });
    console.log(id, detected ? "caught" : "NOT proven");
    if (!detected) console.error(output.slice(-700));
  }
  writeFileSync("output/bench/mutations.json", JSON.stringify(results, null, 2));
  if (results.some((r) => !r.detected)) process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
