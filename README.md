# pi-posttrain-loop

用 Pi Agent 组合不同的 Skill，制作 CPT、SFT、CoT、DPO 训练集和 Test / Eval 评测集。项目只负责数据集制作，范围见 [PRD](PRD.md)，实现方式见[架构总览](docs/architecture/overview.md)。

## 开始使用

在仓库根目录使用 Node.js 22.19 或更新版本。以下命令安装依赖、查看本地进度和命令帮助。

```sh
npm ci
npm run status
npm run sft -- --help
```

需要调用模型时，参照 [.env.example](.env.example) 在本地配置 `.env`。已有文件请保留。密钥、私有语料和用量记录不要提交。

新 SFT 流程可从空库开始。参见[普通问答与概念辨析](docs/datasets/sft.md#独立生产流程)。

## 从底库开始

已有目标工作库时可以直接进入对应的数据集说明。以下示例使用 `weimingzi`，先运行 `npm run status` 或 `npm run status -- --json` 核对已有材料和进度。

准备中立语料底库。

```sh
npm run ingest -- weimingzi fetch
npm run ingest -- weimingzi plan --manifest output/ingest-plan.json
npm run ingest -- weimingzi run
npm run ingest -- weimingzi clean --dry-run --report output/clean-preview.md
npm run ingest -- weimingzi clean --report output/clean.md
npm run ingest -- weimingzi status
```

`fetch` 拉取并校验发布包。`plan` 试算聚类和去重，核对清单后再运行 `run`。检查清洗预览中的排除原因后再写入标记。已有底库时先核对来源版本。

按目标准备独立工作库。以下命令只预览，核对范围和数量后移除 `--dry-run` 才会写入。存储位置见[语料与存储](docs/architecture/storage.md)。

```sh
node --import tsx scripts/weimingzi/seed-cpt-db.ts --dry-run
node --import tsx scripts/weimingzi/seed-sft-db.ts --dry-run
node --import tsx scripts/weimingzi/seed-eval-db.ts --dry-run
```

CoT 读取已有 SFT 问答。DPO 复用 SFT 时按 [DPO 说明](docs/datasets/dpo.md)单独准备题库。模型生成、审核、试答和候选采样可能产生费用，各命令的数量限制只作用于对应运行。

## 按任务查阅

- **第一次制作数据**　按上节准备输入，再进入对应的数据集说明。
- **调整生成或审核要求**　先看 [Skill 组合与编写](docs/architecture/skills.md)，包括只替换出题规则的例子。
- **理解实现**　阅读[架构总览](docs/architecture/overview.md)、[运行引擎](docs/architecture/engine.md)和[语料与存储](docs/architecture/storage.md)。
- **修改项目**　参阅 [AGENTS.md](AGENTS.md)、[验证与恢复](docs/verification.md)和[回归清单](docs/bug-properties.md)。

| 制作目标 | 从哪里开始 |
| --- | --- |
| [CPT](docs/datasets/cpt.md) | 从材料选择原文、文章、笔记或综合文本 |
| [SFT](docs/datasets/sft.md) | 选择出题、作答和审核规则 |
| [CoT](docs/datasets/cot.md) | 给已有问答补写并核验推理 |
| [DPO](docs/datasets/dpo.md) | 对同一问题采样，筛选并配对回答 |
| [Eval](docs/datasets/eval.md) | 制作、校验并冻结题集 |

Test 和 Evaluation 是同一种评测集。DPO 制作入口与七类题型已经保留，后续扩产和调优暂停。教材与工程计算方向仍待讨论。
