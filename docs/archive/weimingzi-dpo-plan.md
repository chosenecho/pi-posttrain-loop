# PDR: `weimingzi` Outcome-Based On-Policy DPO 流水线设计方案

- **文档类型**：Preliminary Design Review（DPO 偏好数据构建与工程落地方案）
- **状态**：Approved & Implementing
- **日期**：2026-12-05
- **主攻目标**：**去 AI 味、去端水（庸俗折中）**，强化基准模型在纯文本口语锋芒、拆前提与明确判断上的一致性。
- **核心策略**：**Outcome-Based On-Policy DPO**——评估只看剥离 `<think>` 后的最终正文；配对与导出原样保留基准模型采样自带的完整 `<think>\n...\n</think>\n\n正文`。

---

## 1. 背景与核心设计决策

### 1.1 为什么不评 `<think>`，只评最终正文？
1. **避免过程奖励过拟合**：让外部 LLM Judge 评判 `<think>` 写得好不好，容易把 Judge 对“工整提纲/分点推演”的偏置注入思考链，破坏推理模型原本有效的内在推理习惯。
2. **结果反推过程**：在纯 On-policy 采样中，只要最终正文做到了不端水、无 AI 味、立场稳、推进扎实，它自带的 `<think>` 就是能稳定导出好结果的真实思考路径；DPO loss 作用在完整序列上，会自然强化好路径、抑制导出端水/AI 味的路径。
3. **裁判更准、成本减半**：剥离 `<think>` 后再交给 Judge，裁判不会被冗长的思考过程迷惑，100% 聚焦在最终输出的“去 AI 味 / 去端水”。

### 1.2 为什么坚持纯 On-Policy（不混入 Off-Policy `gold_cot`）？
- `data/weimingzi-sft-cot.sqlite` 的正式训练题库足够充裕，不需要强行覆盖每一道题。
- 如果拿教师模型生成的 `gold` 当 `chosen`、基准模型采样当 `rejected`，DPO 极易学到“教师词频/长度捷径”而非真正改掉端水和 AI 味。
- 纯 On-policy 从基准模型自身高多样性采样（$N = 4 \sim 6$，`temperature = 0.85 ~ 1.0`）里选优配对，分布完全贴合当前策略模型，训练最稳。若某题 $N$ 次采样全差或全无明显区分度，直接跳过（宁缺毋滥）。

---

## 2. 评估“哪个回答更好”的三层漏斗

### 第一层：零成本代码硬规则（`src/dpo/rules.ts`）
先拆分原始输出为 `(thinking, answer)`（兼容内联 `<think>...</think>` 与 OpenAI-compatible `reasoning_content` 字段，统一规范化为 `inline` 格式）：

1. **`<think>` 两条极简防呆规则（不评价思考内容好坏）**：
   - **结构完整**：存在未闭合 `<think>` 标签或正文为空 → 标记 `broken`，**既不做 `chosen` 也不做 `rejected`**（避免用格式损坏样本稀释“去 AI 味/端水”的梯度信号）。
   - **防发散/复读**：`<think>` 超过 `maxThinkChars`（默认 2500 字）或出现明显局部复读死循环 → 标记 `think_runaway`，**禁止作为 `chosen`**（避免鼓励无限碎碎念）。
2. **正文去 AI 味 / 去格式污染检查**：
   - Markdown 结构污染（标题 `#`、无序/有序列表、加粗小标题）；
   - 高频 AI 套话与端水模板（如“综上所述”“总而言之”“值得注意的是”“诚然……但是”“需要辩证地看待”“一方面……另一方面”）；
   - 第三人称阅读理解腔（“作者认为”“视频里说”“原稿提到”）；
   - 长度偏离对应 `sourceProfile` 合理区间。

### 第二层：单点准入裁判（`dpo.screen`）
仅对通过结构完整检查的候选正文调用单点裁判（输入：对话历史 + 当前问题 + `material` 立场摘要/参考答案锚点 + **剥离 `<think>` 后的正文**），输出结构化标签：
- `hedging: boolean`（是否端水/和稀泥/各打五十大板/回避判断）
- `aiTone: 0 | 1 | 2`（`0` 自然口语当面拆解，`1` 轻微书面客服腔，`2` 明显八股/说教/AI 腔）
- `stanceOk: boolean`（是否符合原稿核心立场与分析框架）
- `hallucinated: boolean`（是否凭空编造事实/出处）
- `score: 0..100`（正文综合质量分）

**`chosen` 准入硬闸门**：
必须同时满足：`!broken && !thinkRunaway && !hedging && aiTone <= 1 && stanceOk && !hallucinated && answerFormatClean && score >= 70`。不满足者进入 `rejected` 候选池，绝不允许“矮子里拔将军”。

### 第三层：双向换位 Pairwise 精判（`dpo.pairwise`）
- 对每道同时存在合格 `chosen` 候选与更差 `rejected` 候选的题目，挑选分差/标签差最显著的一对 `(y_hi, y_lo)`。
- **仅传入剥离 `<think>` 后的两份正文**，执行两次位置互换盲测：`(A = y_hi, B = y_lo)` 与 `(A = y_lo, B = y_hi)`。
- 裁决优先级固定为：
  1. **P0 不端水、敢抓主矛盾、立场稳、不胡编**
  2. **P1 自然口语锋芒、无 AI 八股与客服腔**
  3. **P2 论证推进扎实，且显式惩罚无意义注水长度**
- **准入保留条件**：两次换位裁决必须**完全一致**（无位置翻转），且幅度达到 `clear_win`（剔除 `tie` 与 `slight_win`）。

---

## 3. Pilot 人工校准流程（`review`）

在放大到 1,000–2,000 对正式 DPO 数据前，先跑 20–30 题 Pilot：
1. 执行 `npm run dpo -- weimingzi review --limit 30 --out output/dpo-pilot-review.md` 导出盲评 Markdown 审阅稿（隐藏模型标签与分数，展示题干、正文 A/B、以及可折叠的裁判结论）。
2. 人工抽检核对两项指标：
   - **非平局一致率 ≥ 85%**；
   - **“都太差”误放率 < 5%**。
3. 若未达标，仅迭代 `skills/dpo/screen/SKILL.md` 与 `skills/dpo/pairwise/SKILL.md`，重新执行 `judge` 即可，无需重新采样。

---

## 4. 数据边界与工程架构

严格遵守 `AGENTS.md` 的正交 CLI 与 Pure SQLite 域不变量：

### 4.1 独立数据库与 Seed 脚本
- **独立库**：`data/weimingzi-dpo.sqlite`（运行时零跨库耦合，绝不直连 `weimingzi-sft-cot.sqlite` 或 `weimingzi-eval.sqlite`）。
- **入库脚本**：`scripts/weimingzi/seed-dpo-db.ts`
  - 只读读取 `data/weimingzi-sft-cot.sqlite` 中符合 `isFormalTrainingRun`、无 `toolSteps` 的对话轮次；
  - 优先支持按 `profile`（默认倾向 `trap,medium,short,long`）与 `turnNo` 筛选，支持 `--exclude-videos` 排除 eval holdout 集；
  - 幂等写入 `dpo_prompts` 表（包含 `history_json`、`question`、`source_profile`、`video_key`、`material_excerpt`、`gold_answer`）。

### 4.2 核心表结构（`data/weimingzi-dpo.sqlite`）
- `dpo_prompts`：入库的纯对话题库与参考锚点（按 `source_attempt_id` 唯一幂等）。
- `dpo_sample_runs` / `dpo_samples`：基准模型多采样记录，保存完整 `raw_text`、拆分后的 `thinking_text` / `answer_text`、硬规则检查 `rule_json` 与状态（`ok` / `broken` / `error`）。
- `dpo_judge_runs` / `dpo_screenings` / `dpo_pairs`：单点准入结果与双向换位 Pairwise 精判结果（记录正序/反序两次裁决、一致性标记 `consistent`、胜出幅度 `margin`、最终 `decision`: `accept` / `reject`）。

### 4.3 CLI 命令与 `ms-swift` 导出
- 命令行：`npm run dpo -- weimingzi <status|sample|judge|review|export>`
- 导出格式（对齐 `ms-swift 4.6.0` Qwen3 思考模板与 `src/cot/export.ts`）：
  ```json
  {
    "messages": [
      { "role": "user", "content": "..." },
      { "role": "assistant", "content": "<think>\n...\n</think>\n\n..." }
    ],
    "rejected_response": "<think>\n...\n</think>\n\n..."
  }
  ```
  - 多轮对话时，历史轮次 `assistant` 保持纯正文（不含 `<think>`），仅最后一轮 `chosen` 与 `rejected_response` 保留基准模型采样自带的完整 `<think> + 正文`。
  - 按 `video_key` 分组切分 `train` / `val`（防视频泄漏），并输出 `.manifest.json` 统计报告。
