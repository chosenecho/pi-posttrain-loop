# SFT 问答制作

## 独立生产流程

从 UTF-8 JSONL 开始，每行提供非空的 `source` 来源标识和 `text` 原文。可直接查看[两条合成材料](../../test/fixtures/sft-materials.jsonl)。运行前配置模型。只有 `run` 会调用模型，其他动作只读工作库。默认生产库为 `data/sft-production.sqlite`，与原有业务库隔离。

以下示例在同一个工作库中先制作普通问答，再制作概念辨析问答。每份材料最多出两题，每段对话最多两轮。模型可以判断没有合适问题或提前结束追问。

```sh
npm run sft -- produce run --input test/fixtures/sft-materials.jsonl --plan ordinary --turns 2
npm run sft -- produce run --input test/fixtures/sft-materials.jsonl --plan distinction --turns 2
npm run sft -- produce status --input test/fixtures/sft-materials.jsonl --plan distinction --turns 2
npm run sft -- produce inspect --input test/fixtures/sft-materials.jsonl --plan distinction --turns 2 --out output/audit.jsonl
npm run sft -- produce export --input test/fixtures/sft-materials.jsonl --plan distinction --turns 2 --out output/distinction.jsonl
```

### 组合与续跑

- [TypeScript 制作方案](../../src/sft/production/recipe.ts)选择出题、作答、审核和追问规则。四个角色均可单独覆盖，例如 `--question scenario,distinction --answer explain,style`。短名称对应 [production 目录](../../skills/production/)，也可按相对路径复用就绪规则，如 `medium/answer-style`。要检查所选规则与该角色的输出约定是否兼容。
- `--limit` 为每份材料的出题上限，默认 2。`--turns` 默认 1，`--attempts` 为每轮最多作答次数，默认 3。`--concurrency` 默认 3。`--db` 可指定独立库。换模型另做一批时使用新库，否则按已完成的步骤续跑。
- 状态、检查和导出使用与生产相同的输入、规则、轮次、题量和尝试上限。来源与正文共同标识材料。更换出题规则、顺序、提示词或出题上限会独立出题。仅换作答或审核规则会重新制作对话，沿用题目。切回已完成组合不会再次调用模型。
- Ctrl+C 后重复原命令恢复。生成有效空题单也算已处理。调用失败或格式异常可重试，已完成步骤从库中读取。审核淘汰或耗尽修改次数的记录不会自动重试。任务执行中避免同时启动第二个写入进程。

### 只复审合格对话

记下原运行输出里的 `run.batch`。用 `--rejudge-from` 选择该批次的方案，在本次输入范围内复审该方案已通过的对话。下例假设原批次为 1，使用普通题、两轮和其他默认参数。

```sh
npm run sft -- produce run --input test/fixtures/sft-materials.jsonl --turns 2 --rejudge-from 1 --judge relevance,grounding
```

复审沿用原方案的出题、作答、追问、轮次和尝试上限。逐轮通过时只调用审核。复用旧答不占该轮的作答次数，即使 `--attempts 1` 也能按审核意见重新作答一次。返工后重新生成受影响的后续对话，每轮单独计算作答次数。原结果保留。查询、续跑和导出复审结果时带相同的复审参数。

复审时，`materials` 和 `processed` 只统计当前输入中原方案至少有一段合格对话的材料。这些材料都已完成出题，`unprocessed` 为 0。查看还有多少段对话待复审用 `pending`，调用失败的对话另计入 `failed`。

### 交付和计量

`status` 统计当前材料与方案的进度。`inspect` 导出含来源、规则版本和模型输出的私有审计记录。每条调用的 Skill 名称和 SHA-256 摘要取自实际执行批次。例如，用 `production/ordinary` 查询先前以 `ordinary` 出题的记录，仍显示 `ordinary`。`export` 只写合格对话的 `messages`，按完整消息去重。已有目标文件不会被覆盖。存在失败或未完成项时，导出只覆盖已通过部分。

`run` 统计本次新增结果与实际请求。工作库中的 `batches` 保存方案和汇总，`usage` 保存请求计量。按角色和整批报告命中、明确零命中、未知请求数与覆盖率。命中率按已知输入 Token 加权。可用 `--rates` 指定 JSON 价格文件，提供 `currency` 与每百万 Token 的 `input`、`output`、`cacheRead`、`cacheWrite` 单价。缺价格或统计不全时不估算整批成本。

`accepted` 是本次通过的对话数，`delivered` 是相同输入和方案下去重后新增的可交付数。两项单价分别是 `costPerAccepted` 和 `costPerDelivered`，只包含本批请求。没有新增交付时后一项为空。复审费用不含原批次的出题和作答费用。若 `usageWriteFailed` 为真，工作库的请求明细不全。

合格对话可直接供 [CoT](cot.md) 和 [DPO](dpo.md) 按轮读取。它们可以按实际写入结果的批次编号筛选，多个批次续跑同一方案时应一并选择。

## 既有 weimingzi 工作库


在[已准备的 SFT 工作库](../../README.md#从底库开始)中，`questions` 选择材料生成候选题，`dialogue` 根据题目组织作答、质检和必要的追问。审核通过后再选择导出范围。

### 选择规则

[Profile 定义](../../src/shared/types.ts)列出 `short`、`medium`、`long`、`xlong`、`trap`、`todo`、`clarify`。默认 `medium`。每个 Profile 按角色加载规则，具体内容见 [skills](../../skills/)。只改变题型时可用 `--question-skill`，见[局部替换示例](../architecture/skills.md)。

```sh
npm run sft -- weimingzi status
npm run sft -- weimingzi questions --profile medium --limit 10
npm run sft -- weimingzi dialogue --profile medium --only-unjudged
npm run sft -- weimingzi export --out output/train.jsonl
```

`--limit 10` 限制本次出题材料数。`--only-unjudged` 仍可能选中历史待办题。只处理指定题时用 `--question-ids` 传入逗号分隔的实际题号。导出默认汇总正式运行，限定批次用 `--run` 或 `--runs`。

### 检查交付物

按[导出策略](../../src/sft/export-policy.ts)检查 JSONL 的 `messages`。核对问题在脱离制作材料后是否可读，多轮回答是否承接历史，工具调用和结果是否匹配。使用工具的样本还要核对 `tools` 声明。保留工作库中的来源与审核记录，方便后续 [CoT](cot.md) 或 [DPO](dpo.md) 选取。
