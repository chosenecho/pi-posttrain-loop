# 从语料到数据集

以下示例在仓库根目录运行，使用 `weimingzi`。先执行 `npm run status` 或 `npm run status -- --json`，确认已有材料和工作进度。已有输入时直接进入对应阶段。

## 1. 准备底库

```sh
npm run ingest -- weimingzi fetch
npm run ingest -- weimingzi plan --manifest output/ingest-plan.json
npm run ingest -- weimingzi run
npm run ingest -- weimingzi clean --dry-run --report output/clean-preview.md
npm run ingest -- weimingzi clean --report output/clean.md
npm run ingest -- weimingzi status
```

`fetch` 联网拉取并校验发布包。`plan` 试算聚类和去重，检查清单后再用 `run` 写入底库。检查清洗预览中的排除原因后再写入标记。已有底库时先核对来源版本。

## 2. 只准备所需的工作库

下列各行是独立预览。核对材料范围和数量后，选择对应一行移除 `--dry-run` 才会写入。详见[来源与隔离](architecture/storage.md)。

```sh
node --import tsx scripts/weimingzi/seed-cpt-db.ts --dry-run
node --import tsx scripts/weimingzi/seed-sft-db.ts --dry-run
node --import tsx scripts/weimingzi/seed-eval-db.ts --dry-run
```

CoT 直接使用已有 SFT 问答。DPO 也依赖已有问答，按 [DPO 说明](datasets/dpo.md)单独准备题库。两者无需从底库重新生成材料。

## 3. 按目标制作

| 目标 | 操作顺序 | 交付检查 |
| --- | --- | --- |
| [CPT](datasets/cpt.md) | 分层、选择文本形式、抽检、导出 | 来源簇和留出范围 |
| [SFT](datasets/sft.md) | 出题、对话与质检、导出 | 任务和回答是否匹配 |
| [CoT](datasets/cot.md) | 小批补写、复核、按需扩大、导出 | 推理与答案的一致性 |
| [DPO](datasets/dpo.md) | 采样、筛选、换位比较、导出 | 两次判断是否指向同一回答 |
| [Eval](datasets/eval.md) | 出题、抽检、标定、冻结 | 题集版本、评分依据和清单 |

模型调用前按 [.env.example](../.env.example) 配置服务。生成、审核、试答和采样可能产生费用。各示例分步执行，数量限制只作用于对应命令。已有历史数据时要核对后续阶段的选取范围和输出路径。

遇到中断先查看进度，按阶段支持的条件续跑。交付前检查[文件完整性](verification.md)与样本内容。
