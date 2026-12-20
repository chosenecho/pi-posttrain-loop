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

`tier`、`rewrite`、`synthesize` 返回 `combo`。更换分层、改写、综合或对应审核规则后，同一材料可重新进入相应步骤。切回原组合时复用已有成果。分层会恢复该组合已记录的判断。原文视图不调用模型。

```sh
npm run cpt -- weimingzi status
npm run cpt -- weimingzi rewrite --view v1_essay --rewrite-skill skills/cpt-rewrite-essay/SKILL.md,skills/production/style/SKILL.md --limit 1
npm run cpt -- weimingzi review --combo HASH --out output/cpt/review.md
npm run cpt -- weimingzi export --combo HASH --out output/cpt/essay.jsonl --heldout-out output/cpt/essay-heldout.jsonl
```

将 `HASH` 换成对应组合的完整标识。`status` 列出已记录的组合和完成量。`review` 用于改写稿，`export` 可选改写或综合组合。省略组合时沿用同一材料同一形式或同一主题取最新合格版本的规则。`synthesize --notes-combo HASH` 指定使用哪组笔记。旧记录没有组合标识，仍可按原方式导出。首次使用新组合可能重做，先用小批量核对。

## 示例

```sh
npm run cpt -- weimingzi status
npm run cpt -- weimingzi tier --stratified --limit 50
npm run cpt -- weimingzi rewrite --view v1_essay --tier A,B --limit 10
npm run cpt -- weimingzi review --view v1_essay --limit 10 --out output/cpt/review.md
npm run cpt -- weimingzi export --views v1_essay --no-syntheses --out output/cpt/essay.jsonl --heldout-out output/cpt/heldout.jsonl
```

这里限定导出文章视图，可能包含此前通过的文章。若制作综述，先生成 `v2_notes`，再用 `npm run cpt -- weimingzi synthesize --dry-run` 查看候选组，核对后移除 `--dry-run`。

[导出](../../src/cpt/export.ts)以 `text` 为文本字段，按来源簇划分留出材料，并检查综合记录的来源簇。核对清单与实际行数。留出文件与正式文本分开交付。
