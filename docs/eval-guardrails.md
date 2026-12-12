# 公开通用护栏评测命令清单（EvalScope / lm-evaluation-harness）

本清单用于配合本仓库的私有垂类评测套卷（`theme-eval-v1`，46 题）与手写盲测集（[vibe-and-antibleed.md](../data/eval-private/vibe-and-antibleed.md)，18 题），在 **CPT / SFT / CoT 大版本验收前**检验模型是否出现**灾难性遗忘**或**指令遵循退化**。

---

## 1. 推荐护栏组合（轻量化，单次 5–15 分钟）

| 护栏维度 | 推荐公开数据集 | 抽样规模（快测） | 核心防退化目标 |
| :--- | :--- | :---: | :--- |
| **指令遵循**（最关键） | `ifeval` | 全量 / 200 题 | 防止强风格 SFT/CPT 把模型训成“不按格式输出、爱长篇说教” |
| **推理与逻辑底盘** | `gsm8k` 或 `math_500` | 200 题 | 防止大量人文/口语语料冲散数学与严密逻辑链 |
| **中文综合通识** | `cmmlu` 或 `ceval` | 每科 10–20 题（约 200–300 题） | 防止基础中文常识、社科与理工通识遗忘 |

---

## 2. 方案 A：使用 EvalScope（推荐，与 `ms-swift` 同生态）

### 安装
```bash
pip install -U evalscope
```

### 方式 1：对接本地 vLLM / SGLang / OpenAI 兼容服务（推荐，最快）
先用 `vllm serve` 或 `swift deploy` 把待测模型起在 `http://127.0.0.1:8000/v1`，再一条命令跑完 3 个护栏集：

```bash
# 轻量快测版（每数据集抽样上限，约 5-10 分钟）
evalscope eval \
  --model <你的模型名，如 qwen-weimingzi-sft-v1> \
  --api-url http://127.0.0.1:8000/v1 \
  --api-key EMPTY \
  --eval-type openai_api \
  --datasets ifeval gsm8k ceval \
  --limit 200 \
  --eval-batch-size 16 \
  --generation-config '{"temperature": 0.0, "max_tokens": 1024}' \
  --work-dir output/eval/guardrails/sft-v1
```

> 里程碑大版本终审时，去掉 `--limit 200`（或改为 `--datasets ifeval math_500 cmmlu`）即可跑完整版。

### 方式 2：直接加载本地 HuggingFace 权重（适合测纯 Base / 合并后权重）
```bash
evalscope eval \
  --model /path/to/merged-model \
  --datasets ifeval gsm8k ceval \
  --limit 200 \
  --eval-batch-size 8 \
  --work-dir output/eval/guardrails/base
```

---

## 3. 方案 B：使用 `lm-evaluation-harness`（国际社区通用标准）

### 安装
```bash
pip install -U "lm-eval[api,ifeval]"
```

### 方式 1：对接本地 OpenAI 兼容服务（Chat 模型 / SFT / CoT）
```bash
lm_eval --model local-chat-completions \
  --model_args model=<你的模型名>,base_url=http://127.0.0.1:8000/v1/chat/completions,num_concurrent=8,max_retries=3 \
  --tasks ifeval,gsm8k,cmmlu \
  --limit 200 \
  --apply_chat_template \
  --output_path output/eval/guardrails/sft-v1
```

### 方式 2：直接加载本地权重（特别适合测 **CPT 后的纯 Base 权重**）
```bash
# 纯 Base 权重不需要 apply_chat_template，直接测 loglikelihood / 续写
lm_eval --model hf \
  --model_args pretrained=/path/to/cpt-merged-base,dtype=bfloat16 \
  --tasks cmmlu,ceval-valid,gsm8k \
  --limit 200 \
  --batch_size auto \
  --output_path output/eval/guardrails/cpt-base
```

> **提示**：如果你用的是纯 Base 权重做 CPT 验收，重点看 `cmmlu` / `ceval-valid` / `gsm8k`（`ifeval` 需要具备指令对话能力后再测，即 SFT 之后）。

---

## 4. 三层联合验收闸门（Go / No-Go）

每次准备定版（`cpt-v1` / `sft-v1` / `cot-v1`）时，把三层结果摆在同一张表里对照：

| 评测层 | 数据集 / 工具 | 验收标准（相对上一基线） | 触发不通过时的排查方向 |
| :--- | :--- | :--- | :--- |
| **1. 公开护栏** | `ifeval` + `gsm8k/math_500` + `ceval/cmmlu` | 每项掉分 **≤ 2–3%** | 掉分过大 → 调高通用回放语料比例、降低学习率或减小训练 epoch |
| **2. 垂类主力卷** | `theme-eval-v1`（46 题，`weimingzi-theme-eval.sqlite`） | 均分显著提升，且 `hold_position` / `refuse` / `acknowledge_gap` 行为通过率提升 | 某题型薄弱 → 用 `compare` 看逐题失分点，针对性补强训练配方 |
| **3. 私有防串味** | [vibe-and-antibleed.md](../data/eval-private/vibe-and-antibleed.md)（18 题） | 模块 A 防串味 **零 0 分**（绝不乱串腔调），模块 B 灵魂压测明显优于原基座 | 模块 A 串味 → SFT 中混入适量通用办公/指令/代码数据稀释风格偏置 |
