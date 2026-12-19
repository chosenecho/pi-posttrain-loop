# Eval 评测集制作

交付物是固定版本的题集。模型试答用于检查题目和标定难度。候选模型的正式测评、报告和比较不属于制卷流程。

## 从材料到题目

从[独立 Eval 工作库](../workflows.md)读取材料。[制题流程](../../src/eval/probe-loop.ts)按角色分配规则。`probe-design` 设计问题，`probe-critic` 检查题目，`probe-answer` 和 `answer-style` 共同指导参考作答，`reference-verifier` 核验参考答案。用 `adversary-tactics` 检查评分依据能否识别有迷惑性的错误回答。

```sh
npm run eval -- weimingzi build --limit 10 --max-probes 4
npm run eval -- weimingzi inspect --sample 10 --out output/eval/inspect.md
npm run eval -- weimingzi calibrate --bare-model BARE_ID --grader-model GRADER_ID
```

先抽检题干是否自足、参考答案能否从材料得到支持、评分依据能否区分正确和错误回答。将 `BARE_ID` 和 `GRADER_ID` 替换为实际试答与评分模型。中断时按原有运行或批次编号使用 `--resume-build` 或 `--resume-calibration`。

## 冻结与导出

```sh
npm run eval -- weimingzi freeze --suite eval-v1 --export output/eval/eval-v1.jsonl --manifest-out output/eval/eval-v1.json
npm run eval -- weimingzi suites
```

[冻结逻辑](../../src/eval/suite-freeze.ts)检查运行和标定状态、来源完整性及简单题比例，保存不可变套卷。修改题目后使用新版本名。仅冻结时可以省略两个文件参数。

JSONL 包含 `itemKey`、`videoKey`、`probeType`、`difficulty`、`persona`、`messages` 和 `rubrics`。核对题量、来源分布、评分依据及清单哈希。文件写入发生在库内冻结之后，写盘失败时先用 `suites` 查看该版本是否已存在。
