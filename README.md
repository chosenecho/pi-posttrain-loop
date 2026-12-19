# pi-posttrain-loop

用 Pi Agent 组合不同的 Skill，制作 CPT、SFT、CoT、DPO 训练集和 Eval 评测集。项目范围见 [PRD](PRD.md)。

## 开始使用

在仓库根目录使用 Node.js 22.19 或更新版本。以下命令安装依赖、查看本地进度和命令帮助。

```sh
npm ci
npm run status
npm run sft -- --help
```

需要调用模型时，参照 [.env.example](.env.example) 在本地配置 `.env`。已有文件请保留。密钥、私有语料和用量记录不要提交。

新 SFT 流程可从空库开始。参见[普通问答与概念辨析](docs/datasets/sft.md#独立生产流程)。

## 按任务查阅

- **第一次制作数据**　从[工作流](docs/workflows.md)选择输入来源，再进入对应的数据集说明。`ingest` 负责准备语料。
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

当前示例使用 `weimingzi`。教材和工程计算仍待讨论。[历史资料](docs/archive/README.md)仅供追溯。
