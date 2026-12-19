import { exportEvalSuite } from "../eval/suite-freeze.js";
import { parseArgs } from "node:util";
import {
  buildEvalProbesWorkflow,
  buildEvalReportWorkflow,
  calibrateEvalProbesWorkflow,
  evaluateEvalCandidateWorkflow,
  freezeEvalSuiteWorkflow,
  inspectEvalProbesWorkflow,
  listEvalSuitesWorkflow,
  parseEvalHistoryMode,
  parseProbeTypeFilter,
  parseProbeTypeList,
} from "../eval/workflows.js";
import {
  parseFloatOpt,
  parseIntOpt,
  parseNonNegativeInt,
  parsePositiveInt,
  splitCsvOpt,
} from "../shared/cli-helpers.js";
import { nonEmpty } from "../shared/schema.js";

const EVAL_HELP = `Test / Eval 评测集制作（npm run eval -- <weimingzi|textbook> <动作>）

语料集：
  weimingzi    未明子视频语料（消费 weimingzi-eval.sqlite 已入库材料，制题、标定、冻结与导出）
  textbook     教材语料（尚未实现）

weimingzi 动作：
  build        阶段 1：消费 weimingzi-eval.sqlite 中已入库材料（source_materials）出题、审题、核验
  calibrate    阶段 2：对已通过（accepted）考题进行裸答 + 裁判难度标定
  export       导出已有 Test / Eval 版本，--suite NAME --out FILE [--manifest-out FILE]
  freeze       阶段 3：冻结已标定考题为不可变评测套卷（suite_versions）
  evaluate     旧版候选模型作答工具（独立于制卷）
  report       汇总已批卷评测报告（支持 --suites / --candidates / --out / --json-out）
  compare      对比两个候选模型（--baseline vs --target）分数 Δ 与逐题胜负
  inspect      抽检考题详情与评分卡（--run 按创建者；--execution-run <id|latest> 按执行关联）
  suites       只读查看评测库状态、所有已冻结套卷及最近评测记录

常用示例：
  npm run eval -- weimingzi build --limit 10 --max-probes 4 --concurrency 6
  build 可选 --design-skill FILE --critic-skill FILE --verifier-skill FILE
  npm run eval -- weimingzi calibrate --bare-model <bare> --grader-model <grader> --concurrency 6
  npm run eval -- weimingzi freeze --suite eval-v1
  npm run eval -- weimingzi export --suite eval-v1 --out output/eval/eval-v1.jsonl
  npm run eval -- weimingzi inspect --sample 10 --out output/eval/inspect.md
  npm run eval -- weimingzi suites
`;

async function runWeimingziEvalCli(args: string[]): Promise<void> {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    console.log(EVAL_HELP);
    return;
  }

  const sub = args[0]!.toLowerCase();
  const rest = args.slice(1);

  if (sub === "build") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "eval-db": { type: "string" },
        video: { type: "string" },
        limit: { type: "string" },
        shuffle: { type: "boolean", default: false },
        seed: { type: "string" },
        types: { type: "string" },
        "max-probes": { type: "string" },
        "max-revisions": { type: "string" },
        "max-answer-attempts": { type: "string" },
        rebuild: { type: "boolean", default: false },
        "resume-build": { type: "string" },
        concurrency: { type: "string" },
        "call-attempts": { type: "string" },
        "retry-delay-ms": { type: "string" },
        prompts: { type: "string" },
        skills: { type: "string" },
        "design-skill": { type: "string" },
        "critic-skill": { type: "string" },
        "verifier-skill": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(EVAL_HELP);
      return;
    }

    const result = await buildEvalProbesWorkflow({
      evalDbPath: values["eval-db"],
      videoKeys: splitCsvOpt(values.video),
      limit: parsePositiveInt(values.limit, "--limit"),
      shuffle: values.shuffle,
      seed: parseIntOpt(values.seed, "--seed"),
      probeTypes: parseProbeTypeList(splitCsvOpt(values.types)),
      maxProbesPerVideo: parsePositiveInt(values["max-probes"], "--max-probes"),
      maxRevisions: parseNonNegativeInt(values["max-revisions"], "--max-revisions"),
      maxAnswerAttempts: parsePositiveInt(values["max-answer-attempts"], "--max-answer-attempts"),
      rebuild: values.rebuild,
      resumeBuildRunId: parsePositiveInt(values["resume-build"], "--resume-build"),
      concurrency: parsePositiveInt(values.concurrency, "--concurrency"),
      callMaxAttempts: parsePositiveInt(values["call-attempts"], "--call-attempts"),
      callRetryDelayMs: parseIntOpt(values["retry-delay-ms"], "--retry-delay-ms"),
      promptsDir: values.prompts,
      skillsDir: values.skills,
      designSkillPath: values["design-skill"],
      criticSkillPath: values["critic-skill"],
      verifierSkillPath: values["verifier-skill"],
      onProgress: (msg) => console.error(msg),
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.exitCode) process.exitCode = result.exitCode;
    return;
  }

  if (sub === "calibrate") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "eval-db": { type: "string" },
        run: { type: "string" },
        "execution-run": { type: "string" },
        types: { type: "string" },
        recalibrate: { type: "boolean", default: false },
        "resume-calibration": { type: "string" },
        "abandon-calibration": { type: "string" },
        "bare-model": { type: "string" },
        "grader-model": { type: "string" },
        concurrency: { type: "string" },
        "call-attempts": { type: "string" },
        "retry-delay-ms": { type: "string" },
        prompts: { type: "string" },
        skills: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(EVAL_HELP);
      return;
    }

    const result = await calibrateEvalProbesWorkflow({
      evalDbPath: values["eval-db"],
      runSpec: values.run,
      executionRunSpec: values["execution-run"],
      probeTypes: parseProbeTypeList(splitCsvOpt(values.types)),
      recalibrate: values.recalibrate,
      resumeCalibrationBatchId: parsePositiveInt(values["resume-calibration"], "--resume-calibration"),
      abandonCalibrationBatchId: parsePositiveInt(values["abandon-calibration"], "--abandon-calibration"),
      bareModel: values["bare-model"],
      graderModel: values["grader-model"],
      concurrency: parsePositiveInt(values.concurrency, "--concurrency"),
      callMaxAttempts: parsePositiveInt(values["call-attempts"], "--call-attempts"),
      callRetryDelayMs: parseIntOpt(values["retry-delay-ms"], "--retry-delay-ms"),
      promptsDir: values.prompts,
      skillsDir: values.skills,
      onProgress: (msg) => console.error(msg),
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.exitCode) process.exitCode = result.exitCode;
    return;
  }

  if (sub === "export") {
    const { values } = parseArgs({ args: rest, options: {
      "eval-db": { type: "string" }, suite: { type: "string" }, out: { type: "string" },
      "manifest-out": { type: "string" }, help: { type: "boolean", short: "h" },
    } });
    if (values.help) return console.log(EVAL_HELP);
    console.log(JSON.stringify(await exportEvalSuite({
      evalDbPath: values["eval-db"], suiteName: nonEmpty(values.suite, "--suite"),
      exportPath: nonEmpty(values.out, "--out"), manifestOutPath: values["manifest-out"],
    }), null, 2));
    return;
  }

  if (sub === "freeze") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "eval-db": { type: "string" },
        suite: { type: "string" },
        run: { type: "string" },
        "execution-run": { type: "string" },
        types: { type: "string" },
        "max-easy-ratio": { type: "string" },
        "allow-uncalibrated": { type: "boolean", default: false },
        "allow-active-runs": { type: "boolean", default: false },
        "allow-partial-build": { type: "boolean", default: false },
        export: { type: "string" },
        "manifest-out": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(EVAL_HELP);
      return;
    }

    const result = await freezeEvalSuiteWorkflow({
      evalDbPath: values["eval-db"],
      suiteName: nonEmpty(values.suite, "--suite"),
      runSpec: values.run,
      executionRunSpec: values["execution-run"],
      probeTypes: parseProbeTypeList(splitCsvOpt(values.types)),
      maxEasyRatio: parseFloatOpt(values["max-easy-ratio"], "--max-easy-ratio"),
      allowUncalibrated: values["allow-uncalibrated"],
      allowActiveRuns: values["allow-active-runs"],
      allowPartialBuild: values["allow-partial-build"],
      exportPath: values.export,
      manifestOutPath: values["manifest-out"],
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (sub === "evaluate") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "eval-db": { type: "string" },
        suite: { type: "string" },
        candidate: { type: "string" },
        model: { type: "string" },
        "base-url": { type: "string" },
        "api-key": { type: "string" },
        "history-mode": { type: "string" },
        "system-prompt": { type: "string" },
        "system-prompt-file": { type: "string" },
        "no-system-prompt": { type: "boolean", default: false },
        temperature: { type: "string" },
        "max-tokens": { type: "string" },
        "timeout-ms": { type: "string" },
        "resume-run": { type: "string" },
        "parent-run": { type: "string" },
        limit: { type: "string" },
        "grader-model": { type: "string" },
        "allow-same-model": { type: "boolean", default: false },
        regrade: { type: "boolean", default: false },
        "resume-grade": { type: "string" },
        "abandon-grade": { type: "string" },
        concurrency: { type: "string" },
        "call-attempts": { type: "string" },
        "retry-delay-ms": { type: "string" },
        out: { type: "string" },
        "json-out": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(EVAL_HELP);
      return;
    }

    const result = await evaluateEvalCandidateWorkflow({
      evalDbPath: values["eval-db"],
      suiteName: nonEmpty(values.suite, "--suite"),
      candidate: nonEmpty(values.candidate, "--candidate"),
      modelId: values.model,
      baseUrl: values["base-url"],
      apiKey: values["api-key"],
      historyMode: values["history-mode"] !== undefined ? parseEvalHistoryMode(values["history-mode"]) : undefined,
      systemPrompt: values["system-prompt"],
      systemPromptFile: values["system-prompt-file"],
      noSystemPrompt: values["no-system-prompt"],
      temperature: parseFloatOpt(values.temperature, "--temperature"),
      maxTokens: parsePositiveInt(values["max-tokens"], "--max-tokens"),
      timeoutMs: parsePositiveInt(values["timeout-ms"], "--timeout-ms"),
      resumeRunId: parsePositiveInt(values["resume-run"], "--resume-run"),
      parentRunId: parsePositiveInt(values["parent-run"], "--parent-run"),
      limit: parsePositiveInt(values.limit, "--limit"),
      graderModel: values["grader-model"],
      allowSameModel: values["allow-same-model"],
      regrade: values.regrade,
      resumeGradeBatchId: parsePositiveInt(values["resume-grade"], "--resume-grade"),
      abandonGradeBatchId: parsePositiveInt(values["abandon-grade"], "--abandon-grade"),
      concurrency: parsePositiveInt(values.concurrency, "--concurrency"),
      callMaxAttempts: parsePositiveInt(values["call-attempts"], "--call-attempts"),
      callRetryDelayMs: parseIntOpt(values["retry-delay-ms"], "--retry-delay-ms"),
      outPath: values.out,
      jsonOutPath: values["json-out"],
      onProgress: (msg) => console.error(msg),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (sub === "report" || sub === "compare") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "eval-db": { type: "string" },
        suites: { type: "string" },
        candidates: { type: "string" },
        baseline: { type: "string" },
        target: { type: "string" },
        "history-mode": { type: "string" },
        out: { type: "string" },
        "json-out": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(EVAL_HELP);
      return;
    }

    if (sub === "compare" && (!values.baseline || !values.target)) {
      throw new Error("eval compare 需要同时指定 --baseline <候选名> 与 --target <候选名>");
    }

    const result = await buildEvalReportWorkflow({
      evalDbPath: values["eval-db"],
      suites: splitCsvOpt(values.suites),
      candidates: splitCsvOpt(values.candidates),
      baselineCandidate: values.baseline,
      targetCandidate: values.target,
      historyMode: values["history-mode"] ? parseEvalHistoryMode(values["history-mode"]) : undefined,
      outPath: values.out,
      jsonOutPath: values["json-out"],
    });
    if (values.out || values["json-out"]) {
      console.log(JSON.stringify(result.summary, null, 2));
    } else {
      console.log(result.markdown);
    }
    return;
  }

  if (sub === "inspect") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "eval-db": { type: "string" },
        run: { type: "string" },
        "execution-run": { type: "string" },
        status: { type: "string" },
        type: { type: "string" },
        sample: { type: "string" },
        seed: { type: "string" },
        out: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(EVAL_HELP);
      return;
    }

    const result = await inspectEvalProbesWorkflow({
      evalDbPath: values["eval-db"],
      runSpec: values.run,
      executionRunSpec: values["execution-run"],
      status: values.status,
      probeType: parseProbeTypeFilter(values.type),
      sampleSize: parsePositiveInt(values.sample, "--sample"),
      seed: parseIntOpt(values.seed, "--seed"),
      outPath: values.out,
    });
    if (values.out) {
      console.log(JSON.stringify(result.summary, null, 2));
    } else {
      console.log(result.markdown);
    }
    return;
  }

  if (sub === "suites") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "eval-db": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(EVAL_HELP);
      return;
    }

    const result = listEvalSuitesWorkflow({ evalDbPath: values["eval-db"] });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  throw new Error(
    `未知 eval weimingzi 动作：${args[0]}（可选：build、calibrate、freeze、export、evaluate、report、compare、inspect、suites）`,
  );
}

export async function runEvalCli(args: string[]): Promise<void> {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    console.log(EVAL_HELP);
    return;
  }

  const corpus = args[0]!.toLowerCase();
  const rest = args.slice(1);

  if (corpus === "weimingzi") {
    await runWeimingziEvalCli(rest);
    return;
  }
  if (corpus === "textbook") {
    throw new Error("textbook 语料集的 Eval 评测流程尚未实现（当前仅支持 weimingzi）。");
  }

  throw new Error(`未知 eval 语料集：${args[0]}（可选：weimingzi、textbook；使用 --help 查看说明）`);
}
