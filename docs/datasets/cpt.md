# CPT 文本制作

从[已准备的 CPT 材料](../../README.md#从底库开始)开始。`cpt-tier` 判断材料层级。根据交付用途选择文本形式，无需对每份材料生成所有版本。

| 形式 | 输入与规则 |
| --- | --- |
| `v0_source` | 保留来源文本，走宿主处理路径，无需模型改写 |
| `v1_essay` | `cpt-rewrite-essay` 将材料整理成文章 |
| `v2_notes` | `cpt-rewrite-notes` 整理笔记，可作为综合输入 |
| `v3_synthesis` | `cpt-synthesize` 使用已通过的 A 级笔记制作跨篇综述 |

[改写](../../src/cpt/rewrite.ts)与[综合](../../src/cpt/synthesize.ts)可使用 `cpt-judge` 审核。抽检时将结论、限制条件和例子与来源对照，尤其检查综述是否混淆不同材料的主张。

## 更换组合与续跑

`tier`、`rewrite`、`synthesize` 各自返回本步骤的 `combo`。用 `status` 查看默认分层组合 `tierCombo` 和各组合的完成量。改写和综合的进度同时按分层组合与本步骤的规则组合区分。切回原组合可续跑，原文视图也按分层组合选材，无需调用模型。

`rewrite`、`synthesize`、`review` 和 `export` 可用 `--tier-combo TIER_HASH` 指定分层组合，省略时使用最近登记的带组合标识的分层任务。仅使用该组合已保存的判断。即使任务限量、没有产出或中断，也不会用其他组合补齐。只跑规则预筛不会切换分层组合。指定范围没有合格记录时，导出会报错并保留原文件。

```sh
npm run cpt -- weimingzi status
npm run cpt -- weimingzi rewrite --tier-combo TIER_HASH --view v1_essay --rewrite-skill skills/cpt-rewrite-essay/SKILL.md,skills/production/style/SKILL.md --limit 1
npm run cpt -- weimingzi review --tier-combo TIER_HASH --combo HASH --out output/cpt/review.md
npm run cpt -- weimingzi export --tier-combo TIER_HASH --combo HASH --out output/cpt/essay.jsonl --heldout-out output/cpt/essay-heldout.jsonl
```

将 `TIER_HASH` 和 `HASH` 换成分层和成品各自的完整标识。`review` 用于改写稿，`export` 可选改写或综合组合。省略 `--combo` 时，导出在所选分层内按材料与形式或主题取最新合格版本。`synthesize --notes-combo HASH` 可在所选分层内指定笔记组合。

旧库中已有 `combo` 但没有 `tierCombo` 的改写和综合，按该次制作前最近登记的带标识分层任务归属，沿用原组合标识。更早的无分层标识记录可用 `--tier-combo legacy` 读取。库中从未登记带标识的分层任务时默认使用 `legacy`。历史任务若曾混用规则，仅凭运行顺序无法还原每篇的实际判断，交付前请抽检来源。

## 示例

```sh
npm run cpt -- weimingzi status
npm run cpt -- weimingzi tier --stratified --limit 50
npm run cpt -- weimingzi rewrite --view v1_essay --tier A,B --limit 10
npm run cpt -- weimingzi review --view v1_essay --limit 10 --out output/cpt/review.md
npm run cpt -- weimingzi export --views v1_essay --no-syntheses --out output/cpt/essay.jsonl --heldout-out output/cpt/heldout.jsonl
```

这里限定导出文章视图，可能包含此前通过的文章。若制作综述，先生成 `v2_notes`，再用 `npm run cpt -- weimingzi synthesize --dry-run` 查看候选组，核对后移除 `--dry-run`。

[导出](../../src/cpt/export.ts)以 `text` 为文本字段，按来源簇划分留出材料，并检查综合记录的来源簇。重新分层后，综合稿的所有来源仍为 A 级，才可用于跳过已完成主题或导出。经过分层和留出筛选后，若指定的输出文件都没有可交付记录，原文件和清单保持不变。核对清单与实际行数。留出文件与正式文本分开交付。
