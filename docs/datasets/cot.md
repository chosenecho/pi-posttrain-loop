# CoT 推理样本制作

新版 SFT 使用 `--db data/sft-production.sqlite`，可加 `--runs 1,2` 限定来源批次。保留同一问题的多个版本时默认选最新通过的对话。旧工作库的默认位置不变。

```sh
npm run cot -- weimingzi status --db data/sft-production.sqlite
npm run cot -- weimingzi pilot --db data/sft-production.sqlite --limit 4
npm run cot -- weimingzi export --db data/sft-production.sqlite --out output/cot-train.jsonl
```

`--writer-skill` 和 `--judge-skill` 分别选择补写与审核规则。新版工作库按所选规则、提示词和检查参数跳过已完成轮次。可通过 `--cot-run` 选择某次补写结果。生产库已有的 SFT 任务应先结束再启动写入。

输入来自 SFT 工作库中可用的问答轮次。[生成与审核角色](../../src/cot/roles.ts)都不接收原始转录材料。`cot-writer` 依据问答补写推理，`cot-judge` 核验推理与答案。遇到问题缺少必要条件时，回查输入样本，保持两个角色的来源盲化。

```sh
npm run cot -- weimingzi status
npm run cot -- weimingzi pilot --review-md output/cot-pilot-review.md
npm run cot -- weimingzi review
npm run cot -- weimingzi export --out output/cot-train.jsonl
```

先看试点中是否出现与答案冲突的步骤、无依据前提或重复结论。需要扩大范围时用 `npm run cot -- weimingzi full`。可按 `--profile`、`--runs` 和 `--tier` 缩小输入范围，留意 Profile 与答案长度档位的区别。

[默认导出](../../src/cot/export.ts)按目标轮次展开，历史回答保留正文，仅目标回答带推理。默认将推理置于 `<think>` 标签内，也支持独立的 `reasoning_content` 字段。抽检时核对历史消息、目标轮次和推理字段位置。
