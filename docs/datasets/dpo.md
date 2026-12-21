# DPO 偏好对制作

DPO 制作入口与七类题型 Skill 已保留。当前暂停扩产和调优，以下说明用于维护或重新启动时查阅。已有验收结果见[流程验收](../workflow-acceptance.md#dpo)。

新版 SFT 的来源示例。预览只读，确认范围后去掉 `--dry-run`。使用 `--runs 1,2` 可限定来源批次。再次导入相同的对话轮次会跳过已有记录。

```sh
node --import tsx scripts/weimingzi/seed-dpo-db.ts --main-db data/sft-production.sqlite --dpo-db data/weimingzi-dpo.sqlite --dry-run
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

## 怎样确定偏好

同题多次回答保留独立采样序号。裁判只看去掉推理段的回答正文。[screen](../../skills/dpo/screen/SKILL.md) 先筛选单条回答，[pairwise](../../skills/dpo/pairwise/SKILL.md) 再交换位置比较。

例如第一次 A 胜，换位后应当是 B 胜，才指向同一条回答。还需满足优选资格和胜出幅度要求。平局和方向不一致的结果不能作为明确偏好。详见[配对逻辑](../../src/dpo/pairing.ts)。

## 续跑与交付

使用 `judge --sample-run 1 --screen-skill skills/dpo/screen/SKILL.md --pairwise-skill skills/dpo/pairwise/SKILL.md` 可独立选择初筛和换位比较规则。替换裁判时沿用采样编号并开始新的裁决，不用重新采样。新版问答标为 `production`，长度提示沿用现有的 medium 范围。

续跑用原来的 `--judge-run`，保持裁判模型、采样范围、题目和样本快照、初筛分数线（`--min-chosen-score`）一致。初筛和比较两阶段的系统提示词、Skill 组合及顺序也要一致。旧库可凭完整的初筛标识、提示词和 Skill 摘要续跑。规则不符或记录不足时，续跑会在改写批次和裁决前停止。按提示用原来的 `--sample-run` 新建裁判批次，去掉 `--judge-run` 和 `--reuse-pairs`。新批次独立初筛并双向比较，旧裁决保留。远端模型实际版本发生变化时也要另起批次。

同批次续跑会沿用已完成的初筛。加 `--reuse-pairs` 才会跳过兼容的已完成裁决。调整 `--min-score-gap` 或 `--allow-slight-win` 会重新选对，对符合条件的候选重新双向比较并覆盖原裁决。批次配置记录最近一次续跑的阈值，每条新裁决也记录当次配对阈值。要保留调整前的结果，请另起批次。复核与导出可用 `--judge-run` 固定同一批结果。

切换配对阈值后若中断，批次中可能还留有旧阈值下的裁决。只要存在阈值不一致的裁决，或切换后仍有缺少阈值记录的旧裁决，复核和导出都会停止。用相同阈值和 `--judge-run` 续跑完成重判后再交付。

[导出](../../src/dpo/export.ts)将优选回答写入 `messages` 的末条 assistant 消息，另一条写入 `rejected_response`。两条回答保留原有内联推理。检查二者确实来自相同问题和上下文。
