# DPO 偏好对制作

[灌库脚本](../../scripts/weimingzi/seed-dpo-db.ts)从 SFT 工作库抽取正式、无工具的对话轮次。先预览，核对来源和排除范围后移除 `--dry-run` 写入 DPO 库。下例的 `MODEL_ID` 需替换为实际采样模型标识。

```sh
node --import tsx scripts/weimingzi/seed-dpo-db.ts --profiles trap,medium --limit 30 --dry-run
npm run dpo -- weimingzi status
npm run dpo -- weimingzi sample --model MODEL_ID --n 4 --limit 30
npm run dpo -- weimingzi judge --limit 30
npm run dpo -- weimingzi review --out output/dpo-review.md
npm run dpo -- weimingzi export --out output/dpo-train.jsonl
```

## 怎样确定偏好

同题多次回答保留独立采样序号。裁判只看去掉推理段的回答正文。[screen](../../skills/dpo/screen/SKILL.md) 先筛选单条回答，[pairwise](../../skills/dpo/pairwise/SKILL.md) 再交换位置比较。

例如第一次 A 胜，换位后应当是 B 胜，才指向同一条回答。还需满足优选资格和胜出幅度要求。平局和方向不一致的结果不能作为明确偏好。详见[配对逻辑](../../src/dpo/pairing.ts)。

## 续跑与交付

裁判可用 `--sample-run` 固定采样批次。续跑用原来的 `--judge-run` 和采样范围，加 `--reuse-pairs` 才会跳过兼容的已完成裁决。模型、规则、阈值和样本快照须匹配。远端模型实际版本发生变化时另起批次。复核与导出也可用 `--judge-run` 固定同一批结果。

[导出](../../src/dpo/export.ts)将优选回答写入 `messages` 的末条 assistant 消息，另一条写入 `rejected_response`。两条回答保留原有内联推理。检查二者确实来自相同问题和上下文。
