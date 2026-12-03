# PDR: `weimingzi` 持续预训练（Base 27B + LoRA CPT）数据、训练与评测设计

- **文档类型**：Preliminary Design Review（初步技术与工程设计方案）
- **状态**：Draft（待评审确认后进入 Phase 0 Pilot）
- **日期**：2026-12-04
- **目标基座**：`Qwen3.8 27B Base`（纯预训练基座权重）
- **训练范式**：高秩 LoRA CPT（`all-linear` + 词表/输出头策略）
- **适用范围**：`weimingzi` 语料 CPT 数据管线、开源回放语料混合、LoRA CPT 训练配方及开源 + 闭卷两阶段评测闭环

---

## 1. 背景、目标与边界

### 1.1 背景与核心问题

当前 `pi-posttrain-loop` 的 `weimingzi` 流水线已完成 SFT、源文盲视 CoT 和隔离 Eval 的 SQLite 化重构，但在模型训练侧仍存在一个结构性瓶颈：

- **看稿合成、脱稿训练的知识断层**：SFT 阶段用强模型对照原稿生成高质量问答，但学生模型在推理时并看不到原稿。直接拿 Base 27B 仅靠 SFT 去背诵上千篇视频里的专有概念框架、理论脉络、人物经历与细致区分，极易导致**表层背句式、换问法失忆或自信幻觉**。
- **职责拆分原则**：
  - **CPT（Continued Pretraining）**负责注入领域知识、概念体系、跨篇论证脉络与语言分布；
  - **SFT（Supervised Fine-Tuning）**负责激活对话形态、思考链习惯、工具调用规范与表达风格。
- **前序经验**：此前旧版 Layer 0 脚本过于庞大且把原始口语稿整包灌出，未对内容信息密度分级与多视角书面化重组，已彻底清除。本方案重新从「高质量数据配方 + 极简边界 + 可验证评测闸门」出发进行设计。

### 1.2 设计目标（Goals）

1. **面向 Base 27B + LoRA 的高密度垂类 CPT 数据**：在严格仅消费 `train` 分区的前提下，通过质量分层（Tiering）+ 多视角书面改写（Active Reading）+ 跨篇主题综述，显著提高小规模垂类语料在低秩适配下的知识吸收率。
2. **引入开源通用回放语料（Replay Mix）防遗忘**：通过流式抽样混入高质量中文、英文、数学与代码预训练语料，保住 27B Base 的通用推理、双语与结构化逻辑底盘。
3. **补强型 LoRA CPT 训练方案**：针对普通 SFT LoRA 在 CPT 阶段“只学腔调、注不进知识”的通病，给出明确的秩、挂载层、嵌入层/输出头与学习率配方。
4. **建立「开源测试集 + 闭卷盲测」两阶段量化验收闭环**：先在 Base 阶段用 Held-out PPL 与开源通用测试集检验吸收与防遗忘，再合并权重接同等 SFT 做 A/B 消融，用 `eval.sqlite` 冻结套件与开源基准决定 Go/No-Go。
5. **严守仓库架构不变量**：物理分库隔离、纯 SQLite 域边界、`prompts/` 与 `skills/` 解耦（经由输入 JSON 注入）、Windows SQLite 句柄安全。

### 1.3 非目标（Non-Goals）

- **本期不包含 `textbook` 语料 CPT**：聚焦 `weimingzi` 单一语料验证闭环。
- **本期不实施全参 CPT**：先以低算力成本的高秩 LoRA 验证 CPT 数据配方的真实收益；但导出的 CPT JSONL 格式与混比规范完全兼容未来无缝切换全参 CPT。
- **不在本仓库内造训练框架轮子**：本仓库只负责数据生产、质检、混比导出与评测编排；模型训练交由外部成熟框架（推荐 `ms-swift` 或 `LLaMA-Factory`）执行，通用基准评测交由 `lm-evaluation-harness` 或 `OpenCompass` 执行。

---

## 2. 总体端到端架构

```text
+-----------------------------------------------------------------------------+
| Stage 0: 上游物理隔离入库（严禁下游 TS 域扫描原始文件系统）                  |
|   weimingzi 源稿 -> 跨平台去重/切片聚类 -> 物理硬切分 train(80)/dpo(10)/test(10)
|     ├─ train 分区 -> data/cpt.sqlite (仅 CPT) & data/data-maker.sqlite (SFT)
|     ├─ dpo   分区 -> 封存（待首版 SFT 后做 On-Policy DPO）                   |
|     └─ test  分区 -> data/eval.sqlite (闭卷盲测) + test 纯文本留出集 (PPL)   |
+--------------------------------------┬--------------------------------------+
                                       v
+-----------------------------------------------------------------------------+
| Stage 1: weimingzi 垂类 CPT 语料精炼（data/cpt.sqlite, src/cpt/）            |
|   1) 质量与价值分层 (Tier-A / Tier-B / Drop)                                 |
|   2) 精校原文清洗 + 元信息锚点（标题 / 系列 / 日期）                         |
|   3) 多视角改写合成（书面精炼稿 / 概念框架笔记 / 跨篇主题综述）              |
|   4) 规则 + 忠实度质检闸门（防幻觉、防指令腔、防重复退化）                   |
+--------------------------------------┬--------------------------------------+
                                       v
+-----------------------------------------------------------------------------+
| Stage 2: 开源通用回放抽样 & 混比导出（Replay Mix + Decontamination）         |
|   开源预训练语料流式抽样 (70%–75%) + weimingzi 垂类多视角语料 (25%–30%)      |
|   -> 长度/质量过滤 -> 评测集 N-gram 去污染 -> Shuffle -> 导出 train/val JSONL |
+--------------------------------------┬--------------------------------------+
                                       v
+-----------------------------------------------------------------------------+
| Stage 3: Base 27B 高秩 LoRA CPT 训练（外部框架：ms-swift / LLaMA-Factory）   |
|   Sequence Packing (4K/8K) + Doc Attention Mask + all-linear LoRA (r=64/128) |
|   -> LoRA Checkpoint -> Merge 回 BF16 权重 (Qwen3.8-27B-Base-CPT)            |
+--------------------------------------┬--------------------------------------+
                                       v
+-----------------------------------------------------------------------------+
| Stage 4: 两阶段量化评测与消融验收                                            |
|   [Stage A: Base 阶段] Held-out PPL (weimingzi test + 通用留出集)            |
|                      + 开源 Base 测试集 (C-Eval/CMMLU/MMLU-Pro/GSM8K/HumanEval)
|   [Stage B: SFT 消融]  (Base -> SFT) vs (Base -> CPT -> SFT)                 |
|                      + data/eval.sqlite 冻结闭卷盲测 + 开源 Instruct/IFEval  |
+-----------------------------------------------------------------------------+
```

---

## 3. 语料治理与物理防泄漏规范

### 3.1 物理隔离红线（唯一防泄漏机制）

延续 SFT 架构重构确立的原则——**用入口物理隔离替代运行期逻辑过滤**：

1. **原子聚类切分**：同视频多 P 归并、跨平台（B站 ↔ YouTube）近重复以及长直播与切片包含关系绑定同一 `cluster_id`，以簇为单位切分 `train / dpo / test`（建议 `80% / 10% / 10%`），锁死分区映射表。
2. **物理入库边界**：`data/cpt.sqlite` 的 `materials` 表**只允许写入 `train` 分区的主代表单元**；次级切片成员、重复成员、`dpo` 与 `test` 分区永不进入 `cpt.sqlite`。
3. **衍生语料可追溯**：所有改写稿与跨篇主题综述必须记录 `source_material_ids`（100% 外键关联 `cpt.sqlite` 内的 `materials`），从数据库 schema 层杜绝跨区泄题。
4. **`test` 纯文本留出集**：从 `test` 分区同步导出一份只读纯文本文件（如 `data/eval-cpt-heldout.jsonl`），仅用于 Stage A 计算 Domain Held-out PPL，严禁被任何训练/改写脚本读取。

### 3.2 内容价值分层（Tiering）——解决原始口语稿质量不均

原始视频转写稿里混杂着系统理论课、零散闲聊、公告通知、翻唱与 ASR 残缺稿。CPT 对低质噪声极其敏感，必须先做轻量分层（规则初筛 + 低成本 LLM 打标）：

| 层级 | 内容特征 | CPT 处理策略 |
| :--- | :--- | :--- |
| **`Tier-A`（核心知识）** | 体系课、深度哲学/社科长讲、概念辨析、原典精读、结构清晰的专题论述 | 保留精校原文 + 生成全套多视角改写 + 参与跨篇主题综述（允许适度 1.5x–2x 有效覆盖） |
| **`Tier-B`（一般有效）** | 时评、单点问题讨论、经历分享、中等信息密度的完整文稿 | 保留精校原文 + 仅生成「书面精炼稿」视角（1x 覆盖） |
| **`Tier-C`（剔除 `drop`）** | 过短文本（`< 300` 字）、纯公告/抽奖/声明、填词翻唱、纯直播弹幕寒暄、ASR 严重乱码或上下文大段缺失 | **不进入 CPT**（避免注入低质口语噪声与复读模板） |

### 3.3 原文清洗与元信息锚点

- **清洗底线**：修正常见空白/零宽字符、明显的重复口头禅连串、时间戳残留；**不篡改专有术语与核心表达**。
- **结构化头部锚点**：每篇 `weimingzi` 文本（含原文与改写稿）在开头附带简短、自然的纯文本上下文头（非 Chat 模板、非指令格式），帮助模型区分系列语境与时间线：
  ```text
  标题：【主义主义】……
  系列：主义主义 / 哲学专题
  日期：2021-07
  正文：
  ……
  ```

---

## 4. CPT 数据配方与开源回放训练集设计

### 4.1 为什么 LoRA CPT 特别依赖多视角改写（Active Reading）

全参 CPT 可以通过海量上下文隐式建立概念连接，而 **LoRA 的低秩更新容量有限**：如果同一个核心概念只以单一、松散的口语长句出现一次，LoRA 往往只学到表层语感，SFT 后换种问法依然提取不出知识。

因此对 `weimingzi` `train` 语料构造 **4 种无指令纯文本视角**（全部为陈述/论述体，**严禁生成一问一答的 SFT 形态**，避免破坏 Base 分布）：

| 视角 ID | 名称 | 目标对象 | 核心作用 | 约束与防污染规则 |
| :--- | :--- | :--- | :--- | :--- |
| **`v0_source`** | 精校原文 | `Tier-A` + `Tier-B` | 保留原生论证节奏、语言分布、术语习惯与独特风格 | 仅做格式与明显噪声清理；长文按自然语义章节拆段（单段建议 `1.5K–6K` 字，带标题与章节锚点） |
| **`v1_essay`** | 书面化精炼稿 | `Tier-A` + `Tier-B` | 去除口语碎词、重复绕弯与直播插话，压缩为高信息密度书面论述 | 忠实于原文论点与逻辑链，不得新增原稿未提及的外部事实或虚构例证 |
| **`v2_notes`** | 概念与框架笔记 | 仅 `Tier-A` | 抽离核心术语定义、概念区分（A vs B）、理论推演步骤与适用边界 | 纯百科/学术笔记体，禁止出现“本文主要讲了……”“作者认为……”等模板化元废话 |
| **`v3_synthesis`** | 跨篇主题综述 | 仅 `Tier-A`（同主题 3–6 篇聚合） | 串联分散在多篇视频里的同一概念演进与相互印证，消除知识孤岛 | 仅允许聚合 `train` 内部文稿；显式保留各观点对应的时间/语境差异，避免强行缝合 |

#### 改写质检闸门（必须全部通过才允许导出）
1. **结构与格式规则校验**：无 `User:`/`Assistant:`/`问：`/`答：` 对话腔；无“好的，以下为您整理”等助手元话语；字符长度落在合理压缩比区间（如 `v1_essay` 为原文的 `35%–85%`）；无高重复 n-gram 复读死循环。
2. **忠实度审查（抽检 / Judge）**：Phase 0 先人工盲审 50 篇；全量阶段用轻量 Judge 角色对照原稿核验是否出现**立场反转、核心术语篡改、凭空编造史实/数据**，不通过则打回重写或丢弃该视角（仍保留 `v0_source`）。

### 4.2 开源通用回放训练集（Replay Mix）选型

**原则**：绝不全量下载 TB 级原始数据集，统一采用 **HuggingFace `datasets` 流式拉取（`streaming=True`）或 ModelScope 分片抽样**，按配比精准抽取目标 token 量即可。

结合 `weimingzi` 偏**中文社科、哲学思辨、人文评论**的语域特征，开源回放池分 3 大类：

| 类别 | 推荐开源数据集（HF / ModelScope） | 筛选与抽样建议 | 在配方中的作用 |
| :--- | :--- | :--- | :--- |
| **1. 中文高质量通用 & 人文社科** | • `BAAI/CCI3-HQ`（HF / ModelScope）<br>• `BAAI/CCI4` 系列（如 `CCI4.0-M2`）<br>• `BAAI/IndustryCorpus2`（HF / ModelScope）<br>• `HuggingFaceFW/fineweb-2`（`cmn_Hani`） | 优先保留高分/长文（`>= 500` 字）；`IndustryCorpus2` 重点抽取**人文社科、教育、历史文学、法律经济**等子集 | 保住中文书面表达与通用常识，稀释口语碎词，同时平滑衔接 `weimingzi` 的人文语域 |
| **2. 英文高质量知识 & 百科** | • `HuggingFaceFW/fineweb-edu`（`score >= 3` 或 `>= 4`）<br>• `wikimedia/wikipedia`（中/英文最新版） | 过滤极短词条与列表页，优先抽取连贯长段落 | 保住双语能力；对齐西方哲学/社科外文原典概念与术语，提供高密度事实定义 |
| **3. 数学与代码逻辑底盘** | • `HuggingFaceTB/finemath`（`finemath-4plus`）或 `open-web-math/open-web-math`<br>• `bigcode/starcoderdata` / `the-stack-v2`（Python / TypeScript / Markdown 子集） | 过滤自动生成垃圾文件与过短片段，保留含清晰推导过程或注释的文档 | 锚定 Base 27B 的长程逻辑与符号推理底盘，防止纯人文/口语语料拉低整体“智商” |

### 4.3 混合配比与总规模估算（LoRA 友好配方）

假设 `weimingzi` `train` 分区经筛选（剔除 `Tier-C` 后）有效原文约 `10M ~ 14M tokens`，叠加 `v1/v2/v3` 多视角改写后，垂类 CPT 语料总量预估为 **`30M ~ 45M tokens`**。

按 **垂类 25%–30% + 开源回放 70%–75%** 混合，单轮总训练规模控制在 **`120M ~ 180M tokens`**（总纯文本约 `450MB ~ 750MB`，兼顾知识充分暴露与 LoRA 训练效率）：

| 数据块 | 目标占比 | 预估 Tokens（以 150M 总池计） | 备注 |
| :--- | :---: | :---: | :--- |
| **`weimingzi` 垂类语料**（`v0` ~35% + `v1` ~35% + `v2` ~20% + `v3` ~10%） | **25% – 30%** | `37.5M – 45M` | 全部严格源自 `train` 分区 |
| **中文高质量通用 & 社科回放**（CCI3-HQ / IndustryCorpus2 / FineWeb-2 中文） | **35% – 40%** | `52.5M – 60M` | 同步切出 `2M tokens` 留作通用验证集 |
| **英文高质量知识回放**（FineWeb-Edu 高分 + 中英 Wiki） | **15% – 20%** | `22.5M – 30M` | 同步切出 `1M tokens` 留作英文验证集 |
| **数学 + 代码逻辑回放**（FineMath + StarCoderData） | **15% – 20%** | `22.5M – 30M` | 数学与代码大致各半 |

### 4.4 统一清洗、去污染与导出格式

1. **评测集去污染（Decontamination）**：对抽样出的开源回放语料，与下方第 6 节选定的开源测试集（C-Eval / CMMLU / MMLU-Pro / GSM8K / HumanEval）以及 `weimingzi` `test` 留出集执行 **13-gram 精确匹配去污染**，命中即剔除该条回放样本。
2. **标准导出格式（JSONL）**：
   - 训练文件：`output/cpt/weimingzi-cpt-mix-v1.train.jsonl`
   - 通用留出验证文件：`output/cpt/weimingzi-cpt-mix-v1.general-val.jsonl`
   - 每行 schema（兼容 `ms-swift` / `LLaMA-Factory` 预训练 `text` 字段，同时保留可审计元数据，训练加载时仅读 `text`）：
     ```json
     {"text": "...", "source": "weimingzi|cci3_hq|fineweb_edu|finemath|starcoder", "view": "v1_essay", "cluster_id": "cluster:...", "est_tokens": 1820}
     ```
   - 配套清单文件：`output/cpt/weimingzi-cpt-mix-v1.manifest.json`（记录各数据源精确样本数、token 占比、去污染命中数、随机种子与 SHA-256）。

---

## 5. Base 27B + LoRA CPT 训练方案

### 5.1 针对 CPT 的 LoRA 补强配置

普通 SFT 的低秩配置（如 `r=16`、仅挂 `q_proj/v_proj`）在 CPT 阶段几乎无法有效注入新知识。本方案采用 **高秩全线性层 LoRA + 嵌入层消融验证**：

| 参数项 | 推荐基线（Run-1） | 进阶对照（Run-2 消融） | 设计理由 |
| :--- | :--- | :--- | :--- |
| **基座权重** | `Qwen3.8 27B Base` (BF16) | 同左 | 纯 Base 无对话模板包袱，适合续写注入知识 |
| **量化策略** | 优先 **BF16 非量化 LoRA**（显存紧张再降级 QLoRA NF4） | 同左 | CPT 对细粒度分布偏移更敏感，非量化更稳 |
| **`target_modules`** | `all-linear`（`q/k/v/o_proj` + `gate/up/down_proj`） | 同左 | 事实与概念知识大量存储在 MLP/FFN 层，必须挂满 |
| **`lora_rank` / `alpha`** | `r = 64`, `alpha = 128`（开启 `use_rslora = true`） | `r = 128`, `alpha = 256`（`use_rslora = true`） | `rsLoRA` 按 `alpha / sqrt(r)` 缩放，高秩下梯度更稳定 |
| **`modules_to_save`** | 不解冻（先测纯 `all-linear` 基线） | `["embed_tokens", "lm_head"]`（单独小学习率 `1e-5`） | 消融验证解冻词表/输出头对专有术语吸收 vs 遗忘的净收益 |
| **`lora_dropout`** | `0.05` | `0.05` | 抑制小垂类局部过拟合 |

### 5.2 优化器、长度与 Packing 超参

- **Sequence Length & Packing**：`max_length = 4096`（若显存充足可上 `8192`），开启 **Sequence Packing**，文档之间插入 `<|endoftext|>`（EOS），并启用 **Document-level Attention Mask（FlashAttention varlen / `reset_position_ids`）**，防止拼接在同一条序列里的两篇无关文档互相串味。
- **学习率与调度**：
  - LoRA 主学习率：`5e-5` ~ `1e-4`（若使用 `LoRA+`，B 矩阵可用 `2x–4x` 倍率；若解冻 `embed_tokens`/`lm_head`，该参数组单独给 `1e-5` ~ `2e-5`）。
  - Schedule：`warmup_ratio = 0.05` + `cosine` decay（最低学习率比例 `0.1`）。
- **Batch Size 与轮数**：
  - Global Batch Size：`~131K` ~ `262K` tokens/step（即 `seq_len = 4096` 时等效 batch size `32 ~ 64`）。
  - Epochs：**`1` epoch 起步**（150M tokens 约 `600 ~ 1,100` optimizer steps），每 `150 ~ 200` steps 在 `weimingzi test` 留出集与 `general-val` 上同时计算验证 loss / PPL；仅当验证 loss 仍明显下行且通用 PPL 无反弹时才考虑跑第 2 epoch。
- **正则与数值稳定**：`weight_decay = 0.01 ~ 0.05`，`max_grad_norm = 1.0`，`bf16 = true`，开启 Gradient Checkpointing。

### 5.3 显存与训练产出

- **显存估算（27B BF16 LoRA + Gradient Checkpointing + FlashAttention-2）**：
  - 模型静态权重约 `54GB`；加上 `r=64` LoRA 梯度与优化器状态（约 `3–6GB`，若解冻 `embed/lm_head` 视词表大小再增约 `10–15GB`）以及激活值，**单卡 80GB（A100/H100/H800）或 2×48GB / 4×24GB（ZeRO-2/3）**即可顺畅运行；150M tokens 在单机多卡上仅需数小时级。
- **权重合并与衔接 SFT**：
  - 选出验证集综合表现最佳的 checkpoint，执行 `merge_and_unload()` 合并回完整 BF16 权重 `Qwen3.8-27B-Base-CPT`；
  - 保留未合并的 LoRA adapter，必要时可在合并阶段做权重插值缩放（如 `0.7x / 1.0x`），在垂类吸收与通用保持之间细调平衡；
  - 后续 SFT 阶段直接使用合并后的 `Qwen3.8-27B-Base-CPT` 作为新基座（不要在 CPT LoRA 上直接叠训不合并的 SFT LoRA，避免梯度路径混杂）。

---

## 6. 开源测试集与两阶段评测方案

为了避免“训完觉得好像变强了，但说不清强在哪、丢了什么”，本方案设计 **Stage A（Base 阶段快检）** + **Stage B（SFT 端到端消融）** 两道评测闸门。

### 6.1 Stage A：CPT Base 阶段评测（直接评 Base 权重，不加 Chat Template）

在合并得到 `Qwen3.8-27B-Base-CPT` 后，**先不急着跑 SFT**，直接与原始 `Qwen3.8-27B-Base` 做同协议对比：

#### 轴 1：垂类吸收与分布监控（Held-out PPL / BPB）
- **Domain Held-out PPL / BPB**：在严格隔离的 `weimingzi` `test` 分区纯文本留出集上计算 Perplexity 与 Bits-per-Byte。
- **General Held-out PPL**：在未参与训练的开源中文/英文验证分片（`general-val.jsonl`）上计算 Perplexity，监控通用语言分布是否被拉偏。

#### 轴 2：开源通用测试集防遗忘（`lm-evaluation-harness` 或 `OpenCompass`）

所有基准统一使用 **Base 模型标准 Few-Shot 协议（关闭 `--apply_chat_template`）**，保证与原始 Base 完全可比：

| 维度 | 开源测试集 | `lm-eval` 任务名参考 | 协议 | 监控重点 |
| :--- | :--- | :--- | :--- | :--- |
| **中文综合与人文社科** | **C-Eval** | `ceval-valid` | 5-shot (loglikelihood) | 中文知识总分 + 重点盯 `Humanities` / `Social Science` 分项 |
| **中文多学科常识** | **CMMLU** | `cmmlu` | 5-shot (loglikelihood) | 覆盖中文哲学、历史、逻辑、社会学等与 `weimingzi` 邻近学科 |
| **英文高难综合推理** | **MMLU-Pro** | `mmlu_pro` | 5-shot | 检验英文理解与复杂选项辨析是否受损 |
| **数学多步推理** | **GSM8K** | `gsm8k` | 4-shot / 8-shot (gen) | 检验多步逻辑推演底盘是否被口语/人文语料稀释 |
| **代码与符号逻辑** | **HumanEval** | `humaneval` | 0-shot `pass@1` | 检验严谨结构化输出与代码能力是否退化 |

> **说明**：如果希望加快单次实验周转，Phase 2 调参期可先跑 **Domain/General PPL + C-Eval + CMMLU + GSM8K** 快速组合；候选定版前跑满全套 5 项开源基准。

### 6.2 Stage B：CPT + SFT 端到端 A/B 消融（最终收益裁决）

Base 阶段 PPL 下降不等于最终对话一定更好，必须经过下游 SFT 对照验证：

- **对照实验设置**（严格控制 SFT 数据集、超参与随机种子完全一致）：
  - **A 组（Baseline）**：`Qwen3.8-27B-Base` → `weimingzi SFT`
  - **B 组（Treatment）**：`Qwen3.8-27B-Base-CPT`（已 Merge） → `weimingzi SFT`
- **评测套件**：
  1. **本仓库闭卷盲测**（核心垂类指标）：在冻结的 `data/eval.sqlite` 套件上运行：
     ```bash
     npm run eval -- weimingzi evaluate --suite <frozen-suite> --candidate base-sft --out output/eval/base-sft.md
     npm run eval -- weimingzi evaluate --suite <frozen-suite> --candidate cpt-sft --out output/eval/cpt-sft.md
     npm run eval -- weimingzi compare --suites <frozen-suite> --baseline base-sft --target cpt-sft --out output/eval/cpt-ablation.md
     ```
     重点核查：脱稿概念准确度、观点边界忠实度、细节幻觉率。
  2. **开源后训练通用基准**（通用能力复测）：切换至 Instruct/Chat 协议复测 **C-Eval / CMMLU / MMLU-Pro / GSM8K / HumanEval**，并增加 **IFEval**（指令遵循严格准确率），确认 CPT 没有损伤后续 SFT 的指令遵循能力。

### 6.3 量化验收红线（Go / No-Go Gates）

| 阶段 | 通过标准（全部满足才进入下一阶段） | 不达标时的排障方向 |
| :--- | :--- | :--- |
| **Stage A（Base CPT）** | 1. `weimingzi test` PPL 较原 Base **显著下降**（且训练末期无反弹）<br>2. 开源 5 项通用测试集**单项回退 ≤ 2.0 pp、均值回退 ≤ 1.0 pp**<br>3. 通用留出集 PPL 增幅 **< 5%** | • 通用掉点过多 → 降低垂类占比（如 `30% -> 20%`）、降 lr 或调小合并缩放系数<br>• 垂类 PPL 降幅微弱 → 检查 `Tier-A` 改写质量、提高秩 `r=64 -> 128` 或解冻 `embed/lm_head` |
| **Stage B（CPT+SFT 消融）** | 1. `eval.sqlite` 冻结盲测中，B 组在**垂类总分与低幻觉率**上稳定优于 A 组<br>2. 开源通用基准与 **IFEval** 相对 A 组无明显退化（回退 ≤ 1.5 pp） | • Base 变强但 SFT 后优势消失 → 检查 SFT 学习率是否过大洗掉 CPT 权重，或 SFT 数据仍强迫背冷门细节导致过拟合 |

---

## 7. 仓库模块规划与工程边界

严格遵循 `AGENTS.md` 中的正交 CLI 设计与纯 SQLite 域边界：

### 7.1 数据库与目录边界

- **独立数据库**：`data/cpt.sqlite`（在 `src/shared/paths.ts` 新增 `DEFAULT_CPT_DB`，与 `data-maker.sqlite`、`eval.sqlite`、`textbook.sqlite` 物理隔离，零跨库读取）。
- **核心表结构（`src/cpt/store/schema-sql.ts`）**：
  - `materials`：预入库的 `train` 分区主代表文稿（`material_id`, `cluster_id`, `title`, `series`, `published_at`, `content`, `sha256`, `char_count`）；
  - `material_tiers`：质量分层结果（`material_id`, `tier` in `A/B/drop`, `reason`, `model_call_id`）；
  - `rewrites`：单篇多视角改写产物（`rewrite_id`, `material_id`, `view` in `v0_source/v1_essay/v2_notes`, `content`, `status`, `judge_verdict`, `sha256`）；
  - `syntheses`：跨篇主题综述产物（`synthesis_id`, `topic`, `source_material_ids_json`, `content`, `status`, `judge_verdict`）；
  - `export_runs`：导出与混比审计记录（含开源回放源版本、token 统计、去污染计数与产物 SHA-256）。
- **Prompt 与 Skill 解耦**：
  - `prompts/cpt/`：`tier.md`、`rewrite.md`、`synthesis.md`、`judge.md`（纯净 System Prompt）；
  - `skills/cpt-*/SKILL.md`：各视角写作规范与质检标准，经由 `src/cpt/assets.ts` 加载并通过用户 JSON 输入字段 `skill` 注入。
- **CLI 命令面**：遵循 `<pipeline> <corpus> <action>` 正交规范：
  ```bash
  npm run cpt -- weimingzi status
  npm run cpt -- weimingzi tier --limit 50 --concurrency 10
  npm run cpt -- weimingzi rewrite --view v1_essay --tier A,B --limit 50
  npm run cpt -- weimingzi synthesize --limit 20
  npm run cpt -- weimingzi export --out output/cpt/weimingzi-domain.jsonl
  ```
- **Python 配套脚本（`scripts/cpt/`）**：
  - `ingest_weimingzi_split.py`：极简、可审计的上游物理切分与入库脚本（一次性产出 `train` → `cpt.sqlite`/`data-maker.sqlite`，`test` → `eval.sqlite` + held-out PPL 文本，`dpo` 封存）；
  - `mix_replay_corpus.py`：流式拉取 HuggingFace / ModelScope 开源回放语料、执行 13-gram 评测去污染、与 `weimingzi-domain.jsonl` 按目标比例混匀并生成 `manifest.json`。

---

## 8. 分阶段实施路线与风险应对

### 8.1 里程碑计划

| 阶段 | 核心交付物 | 验收动作 |
| :--- | :--- | :--- |
| **Phase 0：小样本 Pilot** | 完成上游物理分库入库 + `src/cpt/` 骨架；抽取 50 篇 `train` 文稿跑通 `tier -> v1_essay / v2_notes -> judge` | 人工抽审 20 篇改写稿，确认去口语化效果、信息密度与零事实幻觉 |
| **Phase 1：全量数据与开源混比** | 跑完全量 `weimingzi` `train` 分层、改写与跨篇综述；跑通 `mix_replay_corpus.py` 生成 ~150M tokens 混合包 + `general-val` | 检查 `manifest.json` 配比准确、去污染日志无异常、所有 `cluster_id` 零泄漏到 `test/dpo` |
| **Phase 2：27B Base LoRA CPT + Stage A** | 用 `ms-swift` / `LLaMA-Factory` 跑 Run-1（`r=64`）与 Run-2（`r=128` 或解冻 `embed/lm_head`） | 跑通 `weimingzi test` PPL + 通用 PPL + 5 项开源 Base 测试集，按 Stage A 红线选出优胜 checkpoint |
| **Phase 3：Merge → SFT 消融 + Stage B** | 合并最优 CPT LoRA，以同等 SFT 数据做 A/B 消融 | 运行 `eval.sqlite` 冻结盲测 `compare` + 开源 Instruct/IFEval 复测，输出正式结论报告 |

### 8.2 主要风险与缓解措施

| 风险 | 表现 | 缓解措施 |
| :--- | :--- | :--- |
| **LoRA 知识注入偏浅** | 口吻像作者，但跨概念推理与冷门细节仍答错 | 多视角 Active Reading 提纯核心概念；挂载 `all-linear` + 高秩 `r=64/128` + `rsLoRA`；通过 Run-2 实测解冻 `embed_tokens`/`lm_head` 的真实增益 |
| **改写阶段引入模型幻觉** | 强模型改写时私自脑补原稿没有的史实、哲学观点或数字 | Prompt/Skill 严格要求“只压缩重组、不外推”；规则校验 + 对照原稿的忠实度 Judge 拦截 |
| **口语/社科语料拉低通用智商** | GSM8K / HumanEval / MMLU-Pro 掉点 | 强制 70%–75% 高质量开源回放（其中数学+代码占 15%–20%）；严格控制 `1` epoch 与小学习率；Stage A 闸门实时监控 |
| **开源回放集污染评测集** | 开源基准虚高，掩盖真实遗忘 | `mix_replay_corpus.py` 强制对全部 5 项开源测试集与 `weimingzi test` 做 13-gram 去污染 |
| **上游切片跨区泄漏** | 直播原片在 `train`、切片在 `test`，导致 PPL 和 `eval` 失真 | 上游按 `cluster_id` 原子硬切分并物理分库，`cpt.sqlite` 永不接触 `test`/`dpo` |

---

## 9. 待确认的开放决策（落地前拍板）

1. **上游数据源状态**：`weimingzi` 源稿目前是准备基于仓库现有的 [export_weimingzi.py](../../scripts/weimingzi/export_weimingzi.py) 导出目录重新做一版极简物理切分入库，还是你本地已经有一份切分好的 `train` / `test` 目录？
2. **训练框架与算力环境**：27B LoRA CPT 准备用 `ms-swift` 还是 `LLaMA-Factory`（以及单卡/多卡显存规格），方便在 Phase 1 导出时直接对齐其预训练配置模板？
3. **Phase 0 改写视角范围**：首版 Pilot 是先跑通 `v0_source + v1_essay + v2_notes` 三个单篇视角快速验证效果，还是同步把 `v3_synthesis`（跨篇主题综述）也纳入首版？
