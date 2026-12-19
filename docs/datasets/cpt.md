# CPT 文本制作

从[已准备的 CPT 材料](../workflows.md)开始。`cpt-tier` 判断材料层级。根据交付用途选择文本形式，无需对每份材料生成所有版本。

| 形式 | 输入与规则 |
| --- | --- |
| `v0_source` | 保留来源文本，走宿主处理路径，无需模型改写 |
| `v1_essay` | `cpt-rewrite-essay` 将材料整理成文章 |
| `v2_notes` | `cpt-rewrite-notes` 整理笔记，可作为综合输入 |
| `v3_synthesis` | `cpt-synthesize` 使用已通过的 A 级笔记制作跨篇综述 |

[改写](../../src/cpt/rewrite.ts)与[综合](../../src/cpt/synthesize.ts)可使用 `cpt-judge` 审核。抽检时将结论、限制条件和例子与来源对照，尤其检查综述是否混淆不同材料的主张。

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
