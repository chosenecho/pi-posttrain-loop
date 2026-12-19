# PDR v2: `weimingzi` 持续预训练（27B Base + LoRA CPT）重新设计方案

- **文档类型**：Preliminary Design Review（v2 重构版，完全对齐当前仓库架构与已入库数据）
- **状态**：Phase 1 Code Complete（`src/cpt/` 含 `v3_synthesis`、`src/cli/cpt.ts`、`prompts/cpt/`、`skills/cpt-*/`、`scripts/cpt/mix_replay_corpus.py` 均已落地并通过验证；训练框架锁定 `ms-swift`）
- **日期**：2026-12-04
- **关联文档**：[workflows.md](../workflows.md)、[weimingzi-deep-eval-plan.md](./weimingzi-deep-eval-plan.md)、[sft-refactor.md](../exp/sft-refactor.md)
- **目标基座**：27B 级纯预训练 Base 权重（BF16，配置项 `<BASE_MODEL_27B>`，训练前确认具体 HuggingFace / ModelScope 仓库 ID）
- **训练范式**：高秩 `all-linear` LoRA CPT（`rsLoRA` + 可选词表/输出头消融）→ Merge 后接 SFT

---

## 1. 为什么旧版计划已过期（与当前仓库现状的 6 处核心变化）

旧版 PDR 写于语料入库与评测重构之前，当前仓库已经发生实质演进，新方案全部基于**真实已落地的基础设施与数据分布**重新设计：

| 维度 | 旧版计划（已过期） | 当前仓库真实状态（v2 新基线） |
| :--- | :--- | :--- |
| **1. 上游语料与入库** | 计划写 `scripts/cpt/ingest_weimingzi_split.py` 提前硬切 `train/dpo/test` | 已落地独立 `src/ingest/` → `data/weimingzi-corpus.sqlite`（含去重聚类与规则清洗）→ `scripts/weimingzi/seed-cpt-db.ts` 已全量灌入 `data/weimingzi-cpt.sqlite` |
| **2. CPT 库状态** | 停留在 `data/cpt.sqlite` 纸面表结构 | `data/weimingzi-cpt.sqlite`（**schema v2**，9 表 + 8 触发器）与 `src/cpt/store/` 已建好并校验通过，内含 **1,857 条材料**（1,735 独立视频 / 1,733 独立簇 / **2,386 万字**） |
| **3. 隔离策略** | 入库前物理硬切 `80/10/10` | 遵循 `AGENTS.md` 新不变量：**全量可用 `lecture` 入库，隔离下沉到导出/评测阶段**；CPT 在 `export` 时按 `cluster_id` 确定性留出 ~5% 仅作 Base 阶段 PPL 验证 |
| **4. 闭卷盲测体系** | 依赖 `data/eval.sqlite` 单篇视频随机抽题 | 已升级为 **40 母题驱动的 `theme-eval-v1`**（`data/eval-themes/` 已备齐 40 张母题卡 + `data/weimingzi-theme-eval.sqlite` 已初始化），专测脱稿泛化与对抗定力 |
| **5. 真实数据长尾特征** | 未排查实际长度与残余噪声 | 实测库内 **263 篇 `>= 25K` 字（最高 82.6K 字）占总字数 39.5%**，且残余少量 `【歌】`、`【转播嘉宾】`、`【鸡毛蒜皮】`——必须引入**分级过滤 + 超长篇语义分段改写** |
| **6. 执行核 API** | 沿用旧的 `PiRuntime` / `LoopSession` / `RoleAssembler` | 引擎已极简化为 `src/engine/`（`createPiClient` / `callRole`），Prompt 与 Skill 经 `assets.ts` 解耦并通过用户 JSON `input.skill` 注入 |

---

## 2. 已入库语料实测画像（`data/weimingzi-cpt.sqlite`）

基于对 `data/weimingzi-cpt.sqlite`（1,857 行）的实时统计：

- **总体规模**：1,857 条材料（`bili_23191782` 1,753 条 / 2,141 万字 + `yt_wujixuanshi` 104 条 / 246 万字），总计 **23,863,842 字**（估算约 **1,670 万 tokens**），时间跨度 `2017–2026`（主体集中在 `2021–2025`）。
- **长度分布（关键工程约束）**：

| 字符区间 | 材料条数 | 总字符数 | 字符占比 | CPT 处理含义 |
| :--- | ---: | ---: | ---: | :--- |
| `< 1,000` 字 | 29 | 20,584 | 0.1% | 含残余 `【歌】`、短碎感言与尾片，重点过 `tier` 规则筛除 |
| `1,000 – 3,000` 字 | 157 | 338,221 | 1.4% | 短专题 / 补遗，单次调用即可改写 |
| `3,000 – 8,000` 字 | 590 | 3,263,570 | 13.7% | 主力中篇，单次调用改写效果最佳 |
| `8,000 – 15,000` 字 | 590 | 6,493,785 | 27.2% | 主力长篇，单次调用仍可完整覆盖 |
| `15,000 – 25,000` 字 | 228 | 4,329,298 | 18.1% | 接近单次改写衰减临界点，需按 2 段语义切分 |
| `>= 25,000` 字（最大 82,584） | 263 | 9,418,384 | **39.5%** | **核心硬骨头**：含《逻辑学》《先验观念论体系》《庶政学专题》及长直播，**必须分段改写 + 汇总**，绝不可单次硬塞导致截断失真 |

- **头部系列特征**：`【主义主义】`(377 篇 / 354 万字)、`【经典译读】`(92 篇 / 249 万字)、`【随便聊聊】`(118 篇 / 184 万字)、`【现实观察】`(130 篇 / 133 万字)、`【直播录像】`(26 篇 / 127 万字)、`【哲学进阶】`(37 篇 / 104 万字)、`【自学课堂】`(32 篇 / 97 万字)、`【实事求是】`(82 篇 / 95 万字)、`【经典阅读】`(36 篇 / 90 万字)、`【意识形态批判】`(52 篇 / 69 万字)、`【现象学】`(21 篇 / 58 万字)、`【原文译读】`(21 篇 / 51 万字) 等——**标题自带强系列结构**，非常适合做规则预标注与后续跨篇主题聚类。

---

## 3. 总体端到端架构（v2）

```text
[已就绪] data/weimingzi-corpus.sqlite (npm run ingest)
            │  scripts/weimingzi/seed-cpt-db.ts (已执行，1,857 materials)
            ▼
+-----------------------------------------------------------------------------+
| Stage 1: 垂类 CPT 语料精炼（src/cpt/ + data/weimingzi-cpt.sqlite v2）        |
|   1) npm run cpt -- weimingzi status     只读总览（复用 CptStore.getSummary）|
|   2) npm run cpt -- weimingzi tier       规则初筛 + LLM 价值分层 (A/B/drop)  |
|   3) npm run cpt -- weimingzi rewrite    多视角生产：                         |
|        • v0_source（零成本规则精洗 + 长文自然段锚点分片，直接 pass）           |
|        • v1_essay （书面精炼稿，超长篇自动语义分段改写 → Judge 门禁）         |
|        • v2_notes （概念与论证框架笔记，仅 Tier-A → Judge 门禁）              |
|   4) npm run cpt -- weimingzi synthesize 跨篇主题综述 v3（仅基于库内 Tier-A  |
|        原生主题簇，严禁读取 data/eval-themes/ 防泄题）                        |
|   5) npm run cpt -- weimingzi export     按 cluster_id 确定性留出 5% heldout |
|        → 导出 train 垂类包 + heldout 纯文本 PPL 评测集（写入 export_runs）    |
+--------------------------------------┬--------------------------------------+
                                       v
+-----------------------------------------------------------------------------+
| Stage 2: 开源回放混比与去污染（scripts/cpt/mix_replay_corpus.py）            |
|   垂类多视角包 (25%–30%) + 开源流式抽样回放 (70%–75%)                         |
|   → 长度/重复过滤 → 13-gram 去污染（对 heldout + 5 项开源测试集）             |
|   → Shuffle → 导出 train.jsonl + general-val.jsonl + manifest.json           |
+--------------------------------------┬--------------------------------------+
                                       v
+-----------------------------------------------------------------------------+
| Stage 3: 27B Base 高秩 LoRA CPT 训练（外部框架：ms-swift `swift pt`）          |
|   Sequence Packing (4K/8K) + Doc Attention Mask + all-linear LoRA (r=64/128) |
|   → 选优 Checkpoint → Merge 回 BF16 权重 (<BASE_MODEL_27B>-CPT)              |
+--------------------------------------┬--------------------------------------+
                                       v
+-----------------------------------------------------------------------------+
| Stage 4: 两阶段量化验收闭环                                                  |
|   [Stage A: Base 阶段] weimingzi heldout PPL + general-val PPL               |
|                      + 开源 Base 测试集 (C-Eval/CMMLU/MMLU-Pro/GSM8K/HumanEval)
|   [Stage B: SFT 消融]  (Base -> SFT) vs (Base -> CPT Merge -> SFT)           |
|                      + data/weimingzi-theme-eval.sqlite (theme-eval-v1 盲测) |
|                      + 开源 Instruct 基准 + IFEval                           |
+-----------------------------------------------------------------------------+
```

---

## 4. Stage 1：垂类 CPT 数据精炼设计（核心升级点）

### 4.1 价值分层（`tier`：规则初筛 + LLM 轻量标注）

先把 `ingest clean` 放行的 1,857 篇做一次面向 CPT 的精准筛选，写入 `material_tiers`：

1. **零成本确定性规则预判（`rule_flags_json`）**：
   - 标题命中 `【歌】`、`【填词翻唱】`、`【唱歌】`、`【转播嘉宾】`、`【鸡毛蒜皮】`、抽奖/通知关键词，或正文 `< 400` 字且无实质概念密度 → 直接标 `drop`（不花 LLM token）。
   - 自动解析标题方括号前缀作为 `series` 初值（如 `【主义主义】` → `主义主义`）。
2. **LLM 轻量分层（其余材料）**：
   - 输出 `tier`（`A` / `B` / `drop`）、标准化 `series`、2–4 个核心主题标签 `topics`（用于后续 `v3_synthesis` 聚类）、简短理由 `reason`。
   - **分层口径**：
     - **`Tier-A`（核心知识骨架，预计 ~40%–50%）**：体系课、哲学/社科/政经/现象学/原典译读、深度概念辨析与理论框架长讲。→ 产出 `v0_source + v1_essay + v2_notes` 并参与 `v3_synthesis`。
     - **`Tier-B`（有效语域与案例，预计 ~35%–45%）**：现实观察、回应信件、行动/生活建议、有完整论点展开的随便聊聊/直播专题。→ 产出 `v0_source + v1_essay`。
     - **`drop`（CPT 噪声剔除，预计 ~10%–15%）**：纯嘉宾转播、零散弹幕寒暄、无实质论点的碎聊/情绪宣泄/翻唱/残缺文本。→ 不进入任何视角与导出。

### 4.2 多视角无指令纯文本设计（解决 25K–82K 超长篇痛点）

全部产出必须是**无指令陈述/论述纯文本**（严禁问答对、严禁“好的，以下为您整理”等助手腔）：

| 视角 | 范围 | 生产方式 | 超长篇（`> 12K` 字）处理策略 | 质检门禁 |
| :--- | :--- | :--- | :--- | :--- |
| **`v0_source`** | `Tier-A` + `Tier-B` | **纯规则确定性清洗**（去时间戳残留/连续口癖噪声 + 统一头部锚点 `标题 / 系列 / 日期`），零 LLM 成本 | 按自然段/二级标题（`## `）在 `6K–10K` 字处平滑拆段，每段保留轻头部锚点（在导出阶段展开为带段序的独立续写文档，避免单篇 80K 字训练切片丢失上下文锚点） | 规则校验通过即 `status = 'pass'`（DB 约束允许 `v0_source` 无需 `judge_verdict`） |
| **`v1_essay`** | `Tier-A` + `Tier-B` | LLM 书面化精炼：去口语碎词、绕弯复述与直播插话，保留完整论点链、专有术语与核心案例 | **`<= 12K` 字**：单次改写；<br>**`> 12K` 字**：宿主机按段落边界切为 `~8K–10K` 字窗口，逐窗独立改写（每窗传入标题 + 前窗 150 字摘要承接），再无缝拼接为完整 `v1_essay` 落库 | **规则初检**（压缩比 `30%–85%`、无对话腔/助手腔、无 n-gram 复读死循环）+ **对照原稿 LLM Judge**（严查立场反转、术语篡改、凭空脑补）→ 仅 `pass` 且 0 issues 才入正式池 |
| **`v2_notes`** | 仅 `Tier-A` | LLM 概念与框架笔记：抽离核心定义、易混概念区分（A vs B）、推演步骤、适用边界与批判靶点 | 同上：超过 `12K` 字先分段抽取结构化要点，再合并去重为一份高密度概念笔记落库 | 同上（额外检查禁止“本文讲了/作者认为”等元废话） |
| **`v3_synthesis`** | 仅 `Tier-A`（3–6 篇同主题聚合） | 仅依据 `material_tiers.topics_json` 聚合库内同主题 `Tier-A` 篇目（**严禁读取 `data/eval-themes/`**），基于各篇已通过的 `v2_notes` 生成跨篇主题综述，显式保留不同年份/语境下的视角推进 | 输入为精炼后的 `v2_notes`（单篇 1K–2.5K 字），3–6 篇总输入天然控制在 `6K–15K` 字内，无需再切分 | `synthesis_sources` 外键强制锁定源材料血缘 + 规则检查 + Judge 核验 |

> **关键收益：先低成本验证，再全量放大**
> 因为 `v0_source` 是零 LLM 成本的确定性清洗，我们既可以先用 **50 篇 Pilot** 校验 `tier + v1_essay + v2_notes + judge` 的质量，也完全可以在必要时把 `v0_source` 当作极简基线与多视角版做消融对照。

### 4.3 导出时防泄漏切分（Export-Time Deterministic Holdout）

完全遵守 `AGENTS.md` 不变量（不改 `seed-cpt-db.ts`、不在入库前破坏性删减库内数据）：

1. **按 `cluster_id` 确定性留出 5%**：
   - 使用固定哈希规则 `sha256("weimingzi-cpt-heldout-v1:" + cluster_id)` 取前 8 hex 字节 mod 100 `< 5`，锁定约 **85–90 个独立簇**作为 `heldout` 集合（支持 `--heldout-ratio 0.05` 与 `--heldout-salt` 配置，结果固化写入 `export_runs.filter_policy_json` 与 `manifest.json`）。
2. **级联排除保证零泄漏**：
   - 训练集 `weimingzi-domain.train.jsonl`：仅导出 `cluster_id NOT IN heldout` 且 `status = 'pass'` 的 `v0_source` / `v1_essay` / `v2_notes`，以及**所有 `synthesis_sources` 均不在 `heldout` 中**的 `v3_synthesis`。
   - 留出集 `weimingzi-heldout.jsonl`：仅导出 `cluster_id IN heldout` 且 `tier IN ('A', 'B')` 的 `v0_source` 精校原文，专供 Stage A 计算 Domain Held-out PPL。
3. **跨库零依赖**：
   - `src/cpt/` 不读取 `weimingzi-sft-cot.sqlite`、`weimingzi-eval.sqlite` 或 `weimingzi-theme-eval.sqlite`；与 `theme-eval-v1` 的隔离通过**不读取 `data/eval-themes/` + 母题评测本身面向新场景迁移**自然保障。

---

## 5. Stage 2：开源通用回放语料与混比设计（Replay Mix）

**核心原则**：不下载 TB 级全量数据集，通过 `scripts/cpt/mix_replay_corpus.py` 流式拉取（HuggingFace `datasets` `streaming=True` / ModelScope 分片），按目标 token 预算精准抽样并做评测去污染。

### 5.1 开源回放池选型与配比（目标总池 ~150M–180M tokens）

假设 `weimingzi` 过滤 `drop`（~12%）和 `5% heldout` 后，有效 `v0_source` 约 `13M–14M tokens`，叠加 `v1_essay`（~`8M–10M`）+ `v2_notes`（~`5M–7M`）+ `v3_synthesis`（~`2M–3M`），垂类高质量纯文本总计约 **`28M–34M tokens`**。

按 **垂类 ~22%–25% + 开源回放 ~75%–78%** 配比（总池 **~140M–150M tokens**，纯文本体积仅 ~500MB–650MB，对 27B LoRA 非常友好）：

| 数据块 | 推荐数据源 | 占比 | 预估 Tokens（以 150M 计） | 作用与筛选要点 |
| :--- | :--- | :---: | :---: | :--- |
| **`weimingzi` 垂类多视角** | `weimingzi-domain.train.jsonl`（`v0` ~40% + `v1` ~30% + `v2` ~20% + `v3` ~10%） | **22% – 25%** | `33M – 37.5M` | 注入概念体系、论证框架与语言分布；Tier-A 可轻微上采样 `1.2x–1.5x` |
| **中文高质量通用 & 社科** | `BAAI/CCI3-HQ` / `BAAI/CCI4` + `BAAI/IndustryCorpus2`（人文社科/教育/历史文学/法律经济）+ `HuggingFaceFW/fineweb-2`（`cmn_Hani`） | **38% – 42%** | `57M – 63M` | 稳住中文书面长文能力与通用常识，稀释口语碎词；同步切 `2M tokens` 作中文 `general-val` |
| **英文高质量知识 & 百科** | `HuggingFaceFW/fineweb-edu`（`score >= 3/4`）+ `wikimedia/wikipedia`（中/英） | **17% – 20%** | `25.5M – 30M` | 稳住双语能力，对齐哲学/社科外文原典术语；同步切 `1M tokens` 作英文 `general-val` |
| **数学与代码逻辑底盘** | `HuggingFaceTB/finemath`（`finemath-4plus`）+ `bigcode/starcoderdata`（Python/TS/Markdown） | **16% – 18%** | `24M – 27M` | 锚定 27B Base 的符号逻辑与多步推理能力，防止人文语料拉低智商 |

### 5.2 去污染与导出契约

- **13-gram 去污染**：抽样出的所有开源回放样本，统一与 `weimingzi-heldout.jsonl` 及 5 项开源测试集（C-Eval / CMMLU / MMLU-Pro / GSM8K / HumanEval）做 13-gram 精确匹配，命中即剔除并记录命中计数。
- **JSONL 格式**（直接兼容 `ms-swift` `swift pt` 预训练 `text` 列）：
  ```json
  {"text": "...", "source": "weimingzi|cci3_hq|industry_corpus2|fineweb_edu|finemath|starcoder", "view": "v1_essay", "cluster_id": "c_...", "est_tokens": 1650}
  ```
- 产出三件套：`output/cpt/mix-v1.train.jsonl`、`output/cpt/mix-v1.general-val.jsonl`、`output/cpt/mix-v1.manifest.json`（同时回写 `weimingzi-cpt.sqlite` 的 `export_runs` 审计表）。

---

## 6. Stage 3：27B Base 高秩 LoRA CPT 训练配方

| 参数 | Run-1 基线（低风险快验） | Run-2 消融（强注入对照） | 设计依据 |
| :--- | :--- | :--- | :--- |
| **基座** | `<BASE_MODEL_27B>`（BF16 纯 Base） | 同左 | 无 Chat Template 包袱，直接续写吸收知识 |
| **精度** | 优先 **BF16 LoRA**（显存受限时降级 QLoRA NF4） | 同左 | CPT 对细粒度权重分布敏感，优先非量化 |
| **`target_modules`** | `all-linear`（`q/k/v/o_proj` + `gate/up/down_proj`） | 同左 | FFN 是事实与概念主存储区，必须挂满 |
| **秩与缩放** | `r = 64`, `alpha = 128`, `use_rslora = true` | `r = 128`, `alpha = 256`, `use_rslora = true` | `rsLoRA` 避免高秩梯度坍缩 |
| **`modules_to_save`** | 不解冻 | `["embed_tokens", "lm_head"]`（单独 lr `1e-5`） | 实测解冻词表/输出头对新术语吸收与遗忘的净收益 |
| **序列与打包** | `max_length = 4096`（显存充裕上 `8192`）+ **Packing** + **Doc Attention Mask** | 同左 | 跨文档 `<EOS>` 隔离，防串味 |
| **学习率与轮数** | `lr = 5e-5 ~ 1e-4`，`warmup = 0.05`，`cosine`（min `0.1x`），Global BS `131K–262K` tokens，**先跑 `1` epoch** | 同左 | 150M tokens ≈ 600–1,100 steps；每 150 steps 同时记录 `weimingzi-heldout` 与 `general-val` loss |
| **合并衔接 SFT** | 选最优 checkpoint `swift export --merge_lora true` 回完整 BF16 权重，保留原始 adapter（支持 `0.7x/1.0x` 缩放插值） | 同左 | 严禁在未合并 CPT LoRA 上直接叠训 SFT LoRA |

### 6.1 `ms-swift` 参考启动命令模板（Run-1 / Run-2 / Merge）

```bash
# Run-1 基线：BF16 all-linear 高秩 rsLoRA（r=64, alpha=128），开启 Packing 与评测监控
swift pt \
  --model <BASE_MODEL_27B> \
  --dataset output/cpt/mix-v1.train.jsonl \
  --val_dataset output/cpt/weimingzi-heldout.jsonl \
  --train_type lora \
  --torch_dtype bfloat16 \
  --target_modules all-linear \
  --lora_rank 64 \
  --lora_alpha 128 \
  --use_rslora true \
  --packing true \
  --max_length 4096 \
  --learning_rate 8e-5 \
  --warmup_ratio 0.05 \
  --lr_scheduler_type cosine \
  --num_train_epochs 1 \
  --eval_steps 150 \
  --save_steps 150 \
  --output_dir output/models/cpt-run1-r64

# Run-2 消融：r=128 + 解冻词表/输出头（embed_tokens / lm_head）
swift pt \
  --model <BASE_MODEL_27B> \
  --dataset output/cpt/mix-v1.train.jsonl \
  --val_dataset output/cpt/weimingzi-heldout.jsonl \
  --train_type lora \
  --torch_dtype bfloat16 \
  --target_modules all-linear \
  --modules_to_save embed_tokens lm_head \
  --lora_rank 128 \
  --lora_alpha 256 \
  --use_rslora true \
  --packing true \
  --max_length 4096 \
  --learning_rate 6e-5 \
  --warmup_ratio 0.05 \
  --lr_scheduler_type cosine \
  --num_train_epochs 1 \
  --eval_steps 150 \
  --save_steps 150 \
  --output_dir output/models/cpt-run2-r128-embed

# 合并最优 checkpoint 回完整 BF16 权重（再交由 Stage A Base 评测与 Stage B SFT 消融）
swift export \
  --adapters output/models/cpt-run1-r64/<best-checkpoint> \
  --merge_lora true \
  --output_dir output/models/base27b-cpt-merged
```

---

## 7. Stage 4：两阶段量化验收闭环（对接 `theme-eval-v1` + 开源测试集）

### 7.1 Stage A：Base 阶段快检（关闭 Chat Template）

合并产出 `<BASE_MODEL_27B>-CPT` 后，先不跑 SFT，与原 `<BASE_MODEL_27B>` 同协议对比：

1. **垂类吸收与分布监控**：
   - `weimingzi-heldout.jsonl`（5% 隔离簇）的 Held-out PPL / BPB；
   - `mix-v1.general-val.jsonl`（中/英通用留出集）的 General PPL。
2. **开源 Base 测试集防遗忘**（`lm-evaluation-harness` / `OpenCompass`，Few-Shot 协议）：
   - **C-Eval**（`ceval-valid`, 5-shot）：盯总分 + `Humanities` / `Social Science`
   - **CMMLU**（`cmmlu`, 5-shot）：覆盖中文哲学、历史、社会学、逻辑
   - **MMLU-Pro**（`mmlu_pro`, 5-shot）：英文高难多学科推理
   - **GSM8K**（`gsm8k`, 4/8-shot）：数学多步推理底盘
   - **HumanEval**（`humaneval`, 0-shot `pass@1`）：代码与严格符号结构

### 7.2 Stage B：CPT + SFT 端到端 A/B 消融（对接 `theme-eval-v1`）

使用**完全相同的 SFT 数据集、超参与随机种子**训练两组对照模型：
- **A 组（Baseline）**：`<BASE_MODEL_27B>` → SFT
- **B 组（Treatment）**：`<BASE_MODEL_27B>-CPT`（已 Merge） → SFT

用本仓库最新母题评测套件直接裁决：
```bash
npm run eval -- weimingzi evaluate --eval-db data/weimingzi-theme-eval.sqlite --suite theme-eval-v1 --candidate base-sft --out output/eval/base-sft.md
npm run eval -- weimingzi evaluate --eval-db data/weimingzi-theme-eval.sqlite --suite theme-eval-v1 --candidate cpt-sft --out output/eval/cpt-sft.md
npm run eval -- weimingzi compare --eval-db data/weimingzi-theme-eval.sqlite --suites theme-eval-v1 --baseline base-sft --target cpt-sft --out output/eval/cpt-ablation.md
```
同步复测开源 Instruct 协议的 5 项通用基准 + **IFEval**（指令遵循严格率）。

### 7.3 量化 Go / No-Go 验收红线

| 阶段 | 通过标准 | 不达标排障手段 |
| :--- | :--- | :--- |
| **Stage A（Base）** | 1. `weimingzi-heldout` PPL 较原 Base 显著下降且末期无反弹<br>2. 开源 5 项基准**单项回退 ≤ 2.0 pp、均值回退 ≤ 1.0 pp**<br>3. 通用留出集 PPL 增幅 **< 5%** | 掉点过多 → 垂类占比降到 `15%–20%`、降 lr 或合并缩放 `0.7x`；<br>PPL 降幅弱 → 查改写质量、切 Run-2（`r=128` / 解冻 `embed/lm_head`） |
| **Stage B（SFT 消融）** | 1. `theme-eval-v1` 40 母题盲测中，B 组在**总分、概念准确度与多轮 `hold_position` 定力**上稳定优于 A 组<br>2. 开源通用基准与 **IFEval** 相对 A 组回退 ≤ 1.5 pp | Base 赢但 SFT 后优势消失 → 检查 SFT lr 是否洗掉 CPT 权重，或减少 SFT 对冷门事实的死记硬背样本 |

---

## 8. 仓库模块规划与代码边界（对齐现有 `src/engine/` 与 `src/sft/`）

### 8.1 目录布局

```text
src/cpt/
├── index.ts              # [已落地] 统一导出
├── store/
│   ├── schema-sql.ts     # [已落地] v2 Schema（9 表 + 8 触发器）
│   └── index.ts          # [已落地] CptStore 门面（TaskSession + WAL + 完整性校验 + 断点恢复查询）
├── assets.ts             # [已落地] 独立加载 prompts/cpt/*.md 与 skills/cpt-*/SKILL.md + CPT_* 配置
├── roles.ts              # [已落地] 纯静态角色（cpt.tier / cpt.rewrite / cpt.synthesize / cpt.judge）
├── rules.ts              # [已落地] 规则初筛、v0_source 确定性清洗与分段、超长篇语义分段、度量统计
├── holdout.ts            # [已落地] 基于 cluster_id 的确定性 heldout 哈希与级联隔离校验
└── workflows.ts          # [已落地] 原子工作流（status / tier / rewrite / synthesize / review / export）

src/cli/cpt.ts            # [已落地] 正交 CLI：npm run cpt -- weimingzi <status|tier|rewrite|synthesize|review|export>
prompts/cpt/              # [已落地] 纯净 System Prompt：tier.md / rewrite.md / synthesize.md / judge.md
skills/cpt-*/SKILL.md     # [已落地] 领域写作与质检规范（cpt-tier / cpt-rewrite-essay / cpt-rewrite-notes / cpt-synthesize / cpt-judge）
scripts/cpt/
└── mix_replay_corpus.py  # [已落地] 流式/本地开源回放 + 13-gram 双轨去污染 + 混比导出与 SQLite 审计回写
```

### 8.2 Schema 增量说明

当前 `data/weimingzi-cpt.sqlite`（v2）已完全满足 `tier` / `rewrite` / `synthesize` / `export` 的核心表需求：
- 超长篇（`> 12K` 字）在内存中按语义窗分段改写、拼接为单篇完整 `v1_essay`/`v2_notes` 写入 `rewrites`（分段元信息记入 `rule_checks_json`），**无需破坏性改表**；
- `v0_source` 在 `rewrites` 中存清洗后的单篇原文，在 `export` 时按配置上限（如 `8K` 字）沿自然段切分为带头部锚点的续写片段输出 JSONL，保持数据库与导出策略解耦。

---

## 9. 分阶段实施路线

| 阶段 | 交付物 | 验收标准 |
| :--- | :--- | :--- |
| **Phase 0：CPT 骨架 + 50 篇 Pilot** | 落地 `src/cpt/`（`assets`/`roles`/`rules`/`holdout`/`workflows`）、`src/cli/cpt.ts`、`prompts/cpt/`、`skills/cpt-*/`；跑通 50 篇跨长度档（含 ≥25K 超长篇）的 `tier → v0/v1/v2 → judge → export` | `npm run check` 全绿；人工盲审 15–20 篇 `v1_essay`/`v2_notes`（含超长篇分段改写），确认信息密度高、无截断漏段、无幻觉与助手腔 |
| **Phase 1：全量垂类精炼 + 开源混比** | 全量 1,857 篇执行 `tier` → `v0_source`（全量零成本）→ `v1_essay` / `v2_notes`（并发断点续跑）→ `v3_synthesis` → `export`；落地 `scripts/cpt/mix_replay_corpus.py` 产出 ~150M tokens 混合包 | `weimingzi-heldout` 簇在训练集零出现；开源 5 项测试集 13-gram 去污染完成；`export_runs` 与 `manifest.json` 账目核对一致 |
| **Phase 2：27B Base LoRA CPT + Stage A** | 用 `ms-swift`（`swift pt` + `swift export --merge_lora true`）跑 Run-1（`r=64`）与 Run-2（`r=128` / 解冻 `embed_tokens+lm_head`）并 Merge | 跑通 `weimingzi-heldout` PPL + `general-val` PPL + 5 项开源 Base 基准，按 Stage A 红线选出优胜权重 |
| **Phase 3：SFT 消融 + `theme-eval-v1` Stage B** | 同等 SFT 对比 `Base→SFT` vs `Base→CPT→SFT` | `theme-eval-v1` 盲测 `compare` 报告 + 开源 Instruct/IFEval 复测，输出正式 Go/No-Go 结论 |

---

## 10. 已拍板决策与 Phase 1 待办

- **外部训练框架**：已锁定 **`ms-swift`**（`swift pt` + `swift export --merge_lora true`，导出 JSONL 与 `manifest.json` 均原生对齐 `ms-swift` `text` 列协议）。
- **Phase 0 范围**：已完整落地单篇流水线（`status` / `tier` / `rewrite` / `review` / `export`），支持 50 篇跨长度档分层 Pilot 验收。
- **Phase 1 待建**：在 Pilot 人工盲审达标后，推进 `v3_synthesis` 跨篇综述工作流与 `scripts/cpt/mix_replay_corpus.py`（流式开源回放 + 13-gram 去污染）。
