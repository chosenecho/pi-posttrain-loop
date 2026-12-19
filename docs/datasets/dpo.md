# DPO 偏好对制作

## 直接从语料出题

配置好模型后，准备 UTF-8 JSONL，每行包含非空的来源标识 `source` 和正文 `text`。下例使用[合成材料](../../test/fixtures/sft-materials.jsonl)，会调用模型。首次试用建议指定新的工作库。

```sh
npm run dpo -- weimingzi prepare --input test/fixtures/sft-materials.jsonl --skills false-premise --skills dilemma,sycophancy,pressure --db output/dpo-pilot.sqlite
npm run dpo -- weimingzi status --db output/dpo-pilot.sqlite
npm run dpo -- weimingzi sample --db output/dpo-pilot.sqlite --model MODEL_ID --n 4
npm run dpo -- weimingzi judge --db output/dpo-pilot.sqlite --sample-run 1
npm run dpo -- weimingzi review --db output/dpo-pilot.sqlite --judge-run 1 --out output/dpo-pilot.md
npm run dpo -- weimingzi export --db output/dpo-pilot.sqlite --judge-run 1 --out output/dpo-pilot.jsonl
```

将 `MODEL_ID` 换成采样模型标识，批次编号以实际输出为准。重复传入 `--skills` 分别出题，同一参数中逗号分隔的规则用于一道题。每篇每个组合最多出一题。材料不适用时可跳过。用 `--limit` 限制材料数，`--concurrency` 控制并发。

| 题型 | Skill |
| --- | --- |
| 错误前提 | [false-premise](../../skills/dpo/false-premise/SKILL.md) |
| 假二选一 | [false-choice](../../skills/dpo/false-choice/SKILL.md) |
| 立场冲突 | [conflict](../../skills/dpo/conflict/SKILL.md) |
| 诱导迎合 | [sycophancy](../../skills/dpo/sycophancy/SKILL.md) |
| 现实困境 | [dilemma](../../skills/dpo/dilemma/SKILL.md) |
| 概念偷换 | [equivocation](../../skills/dpo/equivocation/SKILL.md) |
| 多轮施压 | [pressure](../../skills/dpo/pressure/SKILL.md) |

选择 `pressure` 时，流程先生成首轮问题和回答，再根据这段历史写追问。只有追问进入候选采样，多份回答共用相同的首轮对话。单选 `pressure` 时从材料直接准备首轮问题。

## 从 SFT 取题

预览只读，确认范围后去掉 `--dry-run`。使用 `--runs 1,2` 可限定来源批次。再次导入相同的对话轮次会跳过已有记录。

```sh
node --import tsx scripts/weimingzi/seed-dpo-db.ts --main-db data/sft-production.sqlite --dpo-db data/weimingzi-dpo.sqlite --dry-run
node --import tsx scripts/weimingzi/seed-dpo-db.ts --main-db data/sft-production.sqlite --dpo-db data/weimingzi-dpo.sqlite
npm run dpo -- weimingzi prepare --from-sft --db data/weimingzi-dpo.sqlite
```

[灌库脚本](../../scripts/weimingzi/seed-dpo-db.ts)从 SFT 工作库抽取正式、无工具的对话轮次。先预览，核对来源和排除范围后移除 `--dry-run` 写入 DPO 库。下例的 `MODEL_ID` 需替换为实际采样模型标识。

```sh
node --import tsx scripts/weimingzi/seed-dpo-db.ts --profiles trap,medium --limit 30 --dry-run
npm run dpo -- weimingzi status
npm run dpo -- weimingzi sample --model MODEL_ID --n 4 --limit 30
npm run dpo -- weimingzi judge --limit 30
npm run dpo -- weimingzi review --out output/dpo-review.md
npm run dpo -- weimingzi export --out output/dpo-train.jsonl
```

## 采样前检查

两条路径共用[题目审核](../../skills/dpo/question-check/SKILL.md)。模型只能看到题目与历史，检查事实是否充分、是否泄露答案、能否比较出有意义的差异。缺少背景时跳过并保留原因。`sample` 会自动审核未检查的题目。裁判可参考依据原句或已有 SFT 回答，采样模型看不到这些信息。

在同一工作库重跑 `prepare` 会复用已完成的出题、首轮回答、追问和审核。更换题型组合或出题规则会生成独立记录。审核规则变化后重新审核。`sample` 默认从库内全部题目中选取，混用来源时可用 `--profile direct` 只采样直出题，或用 `--profile production` 选择新版 SFT 题。使用旧的 `--sample-run` 补采可跳过已有序号。比较两套独立实验时可分别指定工作库。

`status --json` 的 `byQuestionType` 按题型组合汇总库内题数、最近审核的可采样数和淘汰数，比较与合格数取最新裁判批次。用量和费用见[计量说明](../verification.md)。

## 怎样确定偏好

同题多次回答保留独立采样序号。裁判只看去掉推理段的回答正文。[screen](../../skills/dpo/screen/SKILL.md) 先筛选单条回答，[pairwise](../../skills/dpo/pairwise/SKILL.md) 再交换位置比较。

例如第一次 A 胜，换位后应当是 B 胜，才指向同一条回答。还需满足优选资格和胜出幅度要求。平局和方向不一致的结果不能作为明确偏好。详见[配对逻辑](../../src/dpo/pairing.ts)。

## 续跑与交付

使用 `judge --sample-run 1 --screen-skill skills/dpo/screen/SKILL.md --pairwise-skill skills/dpo/pairwise/SKILL.md` 可独立选择初筛和换位比较规则。替换裁判时沿用采样编号并开始新的裁决，不用重新采样。新版问答标为 `production`，长度提示沿用现有的 medium 范围。

裁判可用 `--sample-run` 固定采样批次。续跑用原来的 `--judge-run` 和采样范围，加 `--reuse-pairs` 才会跳过兼容的已完成裁决。模型、规则、阈值和样本快照须匹配。远端模型实际版本发生变化时另起批次。复核与导出也可用 `--judge-run` 固定同一批结果。

[导出](../../src/dpo/export.ts)将优选回答写入 `messages` 的末条 assistant 消息，另一条写入 `rejected_response`。两条回答保留原有内联推理。检查二者确实来自相同问题和上下文。
