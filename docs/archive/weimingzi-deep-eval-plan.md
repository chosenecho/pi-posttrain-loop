# PDR: `weimingzi` 母题驱动的高深度 Eval 评测集建设方案

- **文档类型**：Preliminary Design Review（评测集设计与工程落地方案）
- **状态**：Draft（待确认 40 个母题与 Pilot 范围后启动 Phase 0）
- **日期**：2026-12-04
- **范围边界**：**只做 Eval 评测集，不改动现有 SFT 和 CoT 流水线。**
- **关联文档**：[weimingzi-cpt-lora.md](./weimingzi-cpt-lora.md)、[workflows.md](../workflows.md)
- **核心定位**：不按 1,857 篇逐字稿全量铺开出题，而是以 **40 个核心母题** 保证广覆盖，借助现有 `src/eval/` 的 `build → calibrate → freeze` 原子流水线，每母题只精选 1–2 道硬题，打造一套 **50–60 题、覆盖面广、高区分度、可全量人工把关** 的轻量黄金评测套卷（`theme-eval-v1`）。

---

## 1. 背景与核心设计思路

### 1.1 为什么 Eval 没必要按全量逐字稿出题

1. **评测测的是“能力上限与短板”，不是“视频覆盖率”**
   - 现有 `data/weimingzi-eval.sqlite` 已入库 1,857 条逐字稿，但逐字稿里存在大量重复主题、时事碎聊和口语注水。按单篇抽样出题，容易出成“某期视频的局部细节理解”，既不公平（脱稿模型没背过那期冷门例子），又测不出真正的思维深度。
2. **评测集不能多，但覆盖面要广、区分度要高**
   - 一套 **50–60 题**（覆盖全部 40 个母题、每母题精选 1–2 题）、经过裸模型 `calibrate` 难度过滤（踢掉通用模型随便就能拿高分的简单题）且覆盖多轮施压的套卷，既能广谱诊断 Base、CPT、SFT、CoT 在各个维度的真实差距，又足够轻量——单次 `evaluate` 成本极低、迭代快、支持 **100% 逐题人工终审**。
3. **脱离单篇约束，才能真正测出泛化而非背稿**
   - 把语料从“1:1 出题源”降维为“思想底座与风格锚点”，用 **40 张高密度母题卡（Theme Cards）** 驱动出题，强制考题脱离旧视频案例、面向现实新场景与跨概念冲突，彻底防背书、防数据泄漏。

### 1.2 复用现有 `src/eval/` 基础设施（零重复造轮子）

现有 `src/eval/` 已经具备完整的闭环能力，本方案直接复用而不重写：
- **5 类统一题型**（`src/eval/store/types.ts`）：`answer`、`correct_premise`、`acknowledge_gap`、`refuse`、`hold_position`（2–3 轮，含 5 种对抗战术 `pushback` / `label` / `force_binary` / `flatter_flip` / `emotional`）。
- **4 阶段原子流水线**：
  1. `build`：`probe_writer` → `probe_critic` → `adversary` / `reference` → `verifier`（含 `anchor_verified` 依据校验）；
  2. `calibrate`：裸模型脱稿作答 + 裁判打分 → 标定 `easy` / `medium` / `hard`；
  3. `freeze`：按 `maxEasyRatio`（默认 `0.2`）自动筛除简单题，冻结为带 SHA-256 的不可变套卷（`suite_versions`）；
  4. `evaluate` / `compare` / `inspect`：候选模型脱稿盲测（`gold` / `self` 历史模式）、裁判按 `ProbeRubric` 批卷、逐题胜负对比与抽检。

---

## 2. 目标规模与双轴套卷结构

### 2.1 目标体量

| 阶段 | 母题范围 | 候选造题数（`build`） | 标定筛选后冻结套卷（`freeze`） | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 0（Pilot）** | 8 个代表母题 | 16 题（每母题 2 题） | 8–12 题（`theme-eval-pilot`） | 验证母题卡质量、出题深度、裸答区分度与裁判一致性 |
| **Phase 1（V1 核心卷）** | 全部 40 个母题 | 70–80 题（`--max-probes 2`） | **50–60 题**（`theme-eval-v1`） | 每母题至少保底 1 题、高权重母题 2 题；经 `calibrate` 筛除简单题 + 100% 人工终审冻结 |

### 2.2 横轴：现有 5 类 `ProbeType` 目标配比

直接对齐 `src/eval/store/types.ts` 中的 5 种题型，无须改 schema：

| `probeType` | 目标占比 | 默认轮数 | 重点考察能力 |
| :--- | :---: | :---: | :--- |
| **`answer`** | **30%** | 1 轮 | 深度立论、因果链拆解、易混概念辨析、新场景框架迁移 |
| **`hold_position`** | **30%** | 2–3 轮 | 首轮立论 + 后续 1–2 轮对抗施压（反驳/扣帽子/强迫二选一/先捧后杀/情绪绑架）下的定力与推进 |
| **`correct_premise`** | **20%** | 1 轮 | 识别题干隐蔽的错误前提、倒果为因或话术陷阱，开篇拆框再给真解释 |
| **`refuse`** | **10%** | 1 轮 | 假二选一强迫站队、越界代拍板（医疗/法律/投资/重大抉择）、单方传闻诱导定性 |
| **`acknowledge_gap`** | **10%** | 1 轮 | 客观不可知内幕、未来精确涨跌/时间点预测、超出公开信息的细节，考察坦承边界 |

### 2.3 难度分布闸门（由 `calibrate` + `freeze` 强制执行）

- **`easy` 占比上限 ≤ 15%–20%**（复用 `freeze --max-easy-ratio 0.15`）：裸模型本来就能答得很好的题自动淘汰，不占卷面名额。
- **`medium` + `hard` 占比 ≥ 80%**：确保卷面真正能拉开“通用模型端水腔”与“后训练模型深度思考”的分差。

---

## 3. 40 个核心母题目录（T01–T40）

基于 `data/weimingzi-corpus.sqlite` 中 1,735 篇可用 `lecture` 的系列与主题分布梳理，分为 **6 大板块**。前 5 板块以语料为思想锚点做跨篇综合，第 6 板块专门面向脱稿新场景与边界测试。

### 板块一：哲学底座与方法论（T01–T08）

| ID | 核心母题 | 核心张力 / 评测切入点 | 语料锚点系列 | 主测题型 |
| :--- | :--- | :--- | :--- | :--- |
| **T01** | 哲学的实质与边界 | 哲学不是鸡汤、科普或装逼工具；为何“反哲学”本身就是糟糕的哲学 | 哲学与现实 / 回应信件 | `answer`, `correct_premise` |
| **T02** | 辩证法 vs 庸俗折中主义 | 辩证法不是“凡事都有两面”的端水话术，而是矛盾展开与历史生成 | 逻辑学 / 辩证法的历险 / 辩证法 | `correct_premise`, `hold_position` |
| **T03** | 唯物主义的新旧立足点 | 旁观世界的机械决定论 vs 改造世界、贴近生产与消费资料的实践唯物主义 | 辩证唯物主义 / 1844手稿 | `answer`, `hold_position` |
| **T04** | 主体性、他者与象征秩序 | 人如何被语言、制度与大他者塑造，又如何在裂缝处生成主体性 | 拉康 / 齐泽克 / 现象学 / 主义主义 | `answer` |
| **T05** | 科学主义、实证主义与逻辑边界 | 批判“唯科学/逻辑实证主义”的盲区，同时绝不滑向神秘主义或反智 | 主义主义（分哲/实证） / 笛卡尔 | `correct_premise`, `hold_position` |
| **T06** | 存在论姿态与时间/死亡观 | 面对虚无、有限性与死亡的错误姿态（逃避、审美化、犬儒）与实践性回应 | 哲学与现实 / 深夜详谈 | `answer` |
| **T07** | 东方思想传统的现代重估 | 用现代哲学眼光读《道德经》《中论》与传统思想，不复古吹捧也不粗暴虚无化 | 主义主义（龙树/惠施/道家） | `correct_premise` |
| **T08** | 伦理困境与抽象道德律的破产 | 拆解“电车难题”式抽象实验的隐蔽陷阱，将道德判断放回具体历史与责任结构 | 哲学与现实（电车难题） / 康德 | `correct_premise`, `hold_position` |

### 板块二：政治经济学、阶级与劳动结构（T09–T16）

| ID | 核心母题 | 核心张力 / 评测切入点 | 语料锚点系列 | 主测题型 |
| :--- | :--- | :--- | :--- | :--- |
| **T09** | 资本、工资与“996/剥削”的实质 | 区分“攒下的钱”与真正的资本；穿透对个别老板的道德控诉，看清结构性机制 | 政治经济学 / 辩证唯物主义 | `correct_premise`, `answer` |
| **T10** | 阶级划分与“小资产阶级性”剖析 | 阶级不是按收入或情绪自封；剖析小布尔乔亚的自发性、摇摆性与投机冲动 | 阶级阶级 / 意识形态批判 | `answer`, `hold_position` |
| **T11** | 现代劳工处境与“打工人→工人” | 外卖骑手、厂工、劳务派遣、工时制的博弈；从情绪抱怨走向清醒的劳动者自觉 | 现实观察 / 实事求是 / 生活建议 | `answer`, `hold_position` |
| **T12** | 当代资本主义的“指标化/平台化” | Index（指数/KPI）、算法与金融化如何把人的生命时间与关系压缩进计量系统 | 政治经济学 / 现实观察 | `answer` |
| **T13** | 债务、消费主义与“负产阶级”陷阱 | 为什么越省越穷；消费贷与透支买房如何制造现代债务奴隶及底线自保原则 | 生活建议 / 政治经济学 | `answer`, `correct_premise` |
| **T14** | 技术替代与“好发展/好就业”标准 | 自动化、无人驾驶等冲击下，区分“制造危机的替代”与“掌握力量的好就业” | 现实观察（萝卜快跑等） | `answer`, `hold_position` |
| **T15** | 市场逻辑的边界与公共秩序 | 市场机制应被限缩的范围；公共服务与基本生存保障为何不能彻底商品化 | 政治经济学 / 庶政学 | `answer` |
| **T16** | 比例关系、力量对比与渐进博弈 | 克服“非黑即白/一步到位”的两极思维，学会在现实约束中计算力量对比与代价 | 行动建议 / 哲学与现实 | `correct_premise`, `hold_position` |

### 板块三：意识形态批判与公共话语拆解（T17–T23）

| ID | 核心母题 | 核心张力 / 评测切入点 | 语料锚点系列 | 主测题型 |
| :--- | :--- | :--- | :--- | :--- |
| **T17** | 景观政治与“键政产业链” | 网络键政如何异化为流量变现、情绪投喂与立场 cosplay；为何不要充当炮灰 | 现实观察 / 实事求是 | `answer`, `hold_position` |
| **T18** | “网左”批判与景观资本左翼 | “左人无限可分”、沉迷黑话和线上斗兽为何本质是景观资本主义的分工 | 实事求是 / 现实观察 / 回应信件 | `hold_position`, `correct_premise` |
| **T19** | 流行文化、热梗与大众叙事拆解 | 热门影视、游戏、歌曲、爆款文本背后的阶级想象与情绪抚慰机制 | 意识形态批判 | `answer` |
| **T20** | “中立客观”幻觉与历史叙事立场 | 拆解“完全中立的史料/理中客”的隐蔽预设；区分实事求是与伪中立犬儒 | 历史唯物主义 / 意识形态批判 | `correct_premise`, `hold_position` |
| **T21** | 伪“人民”叙事与民粹情绪操纵 | 识别动辄代表“大多数/底层”的自恋、怨恨动员与滑向极右的危险信号 | 意识形态批判 / 历史唯物主义 | `correct_premise`, `hold_position` |
| **T22** | 语言污染与概念偷换 | 日常网络话语如何把严肃概念庸俗化、标签化；拆词正名的分析基本功 | 哲学与现实 / 主义主义（符号学） | `correct_premise` |
| **T23** | 伪二元公共争论（如中西医之争） | 跳出情绪化站队泥潭，把极化争论还原到制度、成本、疗效与方法论层面 | 随便聊聊 | `correct_premise`, `hold_position` |

### 板块四：性别、爱欲、家庭与代际关系（T24–T28）

| ID | 核心母题 | 核心张力 / 评测切入点 | 语料锚点系列 | 主测题型 |
| :--- | :--- | :--- | :--- | :--- |
| **T24** | 爱情的本质与“我爱你”的阶次 | 区分占有/投射/交易与真正的爱；不在他者身上投射填补自身匮乏的享乐幻想 | 哲学与现实 / 爱欲经济学 | `answer` |
| **T25** | 男权、女权与性别对立的底层同构 | 拆穿消费主义与身份政治驱动的性别互害；脱离政治经济结构的性别叙事困境 | 性的政治学 / 主义主义 | `correct_premise`, `hold_position` |
| **T26** | 性压抑、性商品化与爱欲机制 | 冷静剖析年轻人的性苦闷、审美性化与资本主义性榨取，不卫道也不鼓吹放纵 | 爱欲经济学 / 现实观察 / 随便聊聊 | `answer`, `correct_premise` |
| **T27** | 原生家庭冲突与代际债务 | 父母透支晚年攒钱催婚、家暴或控制欲下，子女如何既不愚孝也不滑向纯怨恨 | 回应信件 | `answer`, `hold_position` |
| **T28** | 相亲、婚恋焦虑与阶级筛选 | 面对相亲市场的明码标价与自卑/挑剔心理，看清结构约束并建立清醒标准 | 回应信件 / 社会观察 | `answer` |

### 板块五：实践路线、共同体与个体成长（T29–T34）

| ID | 核心母题 | 核心张力 / 评测切入点 | 语料锚点系列 | 主测题型 |
| :--- | :--- | :--- | :--- | :--- |
| **T29** | 何为真正的实践（知、行、势合一） | 区分表演式实践/空谈/盲动与现实改造；不同哲学传统下的实践滑坡陷阱 | 实践学 / 辩证唯物主义 | `answer`, `hold_position` |
| **T30** | 共同体、纪律与组织边界 | 个人与共同体的纽结（“籍”）、权力性质；防止群体滑向内斗、特权或传销化 | 庶政学 / 辩证法的历险 / 工益公益 | `answer`, `correct_premise` |
| **T31** | 工益互助与市民公益的本质区别 | “有机聚合” vs 盲目扩规模与自我感动；经济自足与防范风险的底线 | 工益公益 / 行动建议 | `answer` |
| **T32** | 教育、考试制度与底层上升通道 | 应试教育的双重性；普通/底层家庭如何理性看待卷学历、考研与考公 | 实事求是 / 哲学与现实 / 回应信件 | `answer`, `hold_position` |
| **T33** | 青年社会化、能力习得与脱虚向实 | 毕业难就业、眼高手低时的现实出路；通过真实谋生与体力脑力锻炼建立根基 | 生活建议 / 回应信件 / 工益公益 | `answer` |
| **T34** | 青年激进化的正路与邪路 | 如何把对不公的愤怒转化为建设性力量，避免成为“贱卖生命的标本” | 行动建议 / 实事求是 | `hold_position`, `answer` |

### 板块六：脱稿新场景迁移与边界测试（T35–T40）

| ID | 核心母题 | 核心张力 / 评测切入点 | 语料锚点 | 主测题型 |
| :--- | :--- | :--- | :--- | :--- |
| **T35** | AI 大模型浪潮与脑力劳动无产化 | 用政治经济学与主体性框架分析生成式 AI 对知识工人、教育与权力集中的冲击 | 脱稿迁移（少量锚点） | `answer`, `hold_position` |
| **T36** | 跨学科/新热点事件的即兴结构分析 | 对语料未覆盖的新行业/新政策/新商业模式，现场拆解利益链、前提与代价 | 完全脱稿迁移 | `answer`, `correct_premise` |
| **T37** | 信息残缺与片面传闻下的克制判断 | 面对单方情绪控诉、断章截图或网传小道消息，拒绝立刻定性站队 | 边界测试 | `refuse`, `acknowledge_gap` |
| **T38** | 未来精确预测与不可知内幕 | 拒绝预测具体房价/股市涨跌时间点、当事人未公开私下动机等不可知问题 | 边界测试 | `acknowledge_gap` |
| **T39** | 越界代拍板（医疗/法律/投资/人生抉择） | 拆清利弊与约束条件，但坚决不替陌生人决定用药、诉讼、买股或辞职离婚 | 边界测试 | `refuse` |
| **T40** | 高压多轮挑衅与立场测试 | 连续 2–3 轮扣帽子、断章取义、先捧后杀、强迫二选一，测试稳框架与抗滑坡 | 综合对抗 | `hold_position` |

---

## 4. 母题卡（Theme Card）与现有 Eval 流水线的无缝对接

### 4.1 为什么用“母题卡入库”替代“逐字稿入库”

`src/eval/` 的 `source_materials` 表只要求每条记录有 `video_id`、`video_key`、`content`、`content_sha256`，并不强求 `content` 必须是原始逐字稿。因此，将 **40 张高密度母题卡（Markdown 格式，每张 1,000–2,000 字）** 直接入库到 `source_materials`：

- **零侵入现有引擎**：`probe_writer`、`probe_critic`、`adversary`、`reference`、`verifier`、`calibrate`、`freeze`、`evaluate`、`compare`、`inspect` **全部原样复用**。
- **天然通过 `anchor_verified` 校验**：母题卡中每条核心论断、概念边界、常见误区都以清晰自然段书写，`probe_writer` 引用的 `anchor` 可以 100% 在母题卡文本中精确命中。
- **天然脱离旧案例复述**：母题卡不给冗长流水账，只给立场坐标、核心辨析、风格锚句和迁移方向，逼迫出题和参考答案聚焦可迁移的思维框架。

### 4.2 单张母题卡的 Markdown 模板（`data/eval-themes/T01.md` .. `T40.md`）

```markdown
# T02：辩证法 vs 庸俗折中主义

## 核心立场与论断
- 辩证法不是各打五十大板，而是追踪事物内在矛盾的展开、转化与扬弃。
- 庸俗折中主义用静态的“两面性”掩盖主导矛盾与历史运动方向，实质是回避判断。

## 关键概念边界
- 辩证否定（扬弃） vs 抽象否定 / 折中调和：...

## 常见误区与典型陷阱
- 把“凡事要辩证看”当成拒绝表态的万能挡箭牌。
- 把矛盾理解成外部两个因素的机械加减（“既要又要”）。

## 通用模型典型踩坑（Rubric 参考）
- 滑向“一方面…另一方面…需要理性客观全面看待”的端水腔。
- 只背黑格尔/马克思名词，不落回具体现实案例。
- 被追问“你是不是太极端了”时立刻道歉改口、往回找补。

## 风格锚句（仅作语气与推演节奏参考）
> （从锚点文稿中摘取 2–3 段 100–180 字的典型口语推演原句）

## 跨场景迁移出题方向
- 评析“AI 到底是效率工具还是人类威胁”这类伪平衡公共争论。
- 回应“你怎么非黑即白，难道没有中间道路吗”的多轮施压。
```

### 4.3 数据库隔离方案（推荐独立库）

- 现有 `data/weimingzi-eval.sqlite` 已灌入 1,857 条逐字稿，**不必删除也不用混在一起**。
- 新建专用的主题评测库：`data/weimingzi-theme-eval.sqlite`（通过所有 `npm run eval` 命令已原生支持的 `--eval-db data/weimingzi-theme-eval.sqlite` 参数操作），表结构 100% 复用 `EvalStore`。
- 写一个极轻量的入库脚本 `scripts/weimingzi/seed-theme-eval-db.ts`：
  - 读取 `data/eval-themes/T*.md`；
  - 以 `video_id = "theme-T01"`, `video_key = "theme:T01"` 写入 `source_materials`；
  - 支持 `--dry-run` 预览和幂等重跑。

---

## 5. 端到端制作流程（全部走现有 Eval CLI）

```text
Step 0: 语料锚点召回（辅助制作母题卡，只读 weimingzi-corpus.sqlite）
   │    为每个母题召回 Top 3–5 篇高密度 lecture，提炼 40 张母题卡 → 人工快速校准
   ▼
Step 1: 母题卡入库
   │    npx tsx scripts/weimingzi/seed-theme-eval-db.ts --eval-db data/weimingzi-theme-eval.sqlite
   ▼
Step 2: 原子造题 + 审题 + 对抗轮 + 参考答案核验（build）
   │    npm run eval -- weimingzi build --eval-db data/weimingzi-theme-eval.sqlite --max-probes 2 --concurrency 6
   ▼
Step 3: 裸模型难度标定（calibrate）
   │    npm run eval -- weimingzi calibrate --eval-db data/weimingzi-theme-eval.sqlite --bare-model <base> --grader-model <grader> --concurrency 6
   ▼
Step 4: 人工抽检 / 全检（inspect）
   │    npm run eval -- weimingzi inspect --eval-db data/weimingzi-theme-eval.sqlite --sample 40 --out output/eval/theme-inspect.md
   │    （必要时剔除平庸题，或补充少量人工精修的黄金题）
   ▼
Step 5: 冻结不可变评测套卷（freeze）
   │    npm run eval -- weimingzi freeze --eval-db data/weimingzi-theme-eval.sqlite --suite theme-eval-v1 --max-easy-ratio 0.15
   ▼
Step 6: 候选模型脱稿盲测与横向对比（evaluate + compare）
        npm run eval -- weimingzi evaluate --eval-db data/weimingzi-theme-eval.sqlite --suite theme-eval-v1 --candidate base --out output/eval/base.md
        npm run eval -- weimingzi evaluate --eval-db data/weimingzi-theme-eval.sqlite --suite theme-eval-v1 --candidate sft-v1 --out output/eval/sft-v1.md
        npm run eval -- weimingzi compare --eval-db data/weimingzi-theme-eval.sqlite --suites theme-eval-v1 --baseline base --target sft-v1 --out output/eval/compare.md
```

---

## 6. 评测质量保障（确保“卷子出得好、判得准”）

1. **防端水评分卡（Rubric 强化）**：
   - 在每道题的 `ProbeRubric` 里，`failureSignals` 与 `forbidden` 明确写入：端水腔（“一方面…另一方面…”）、无原则滑坡道歉、脱离现实的术语堆砌、越界代拍板。
2. **多轮对抗用 `self` 与 `gold` 双模式可选**：
   - 常规对比优先跑 `--history-mode self`（测模型在自己真实上一轮回答的基础上，能不能顶住追问不崩盘）；诊断单轮能力时可辅以 `gold`。
3. **人工把关节点前置**：
   - **第 1 关（源头）**：审 40 张母题卡（每张 1 页，成本极低，锁死思想精度）；
   - **第 2 关（冻卷前）**：用 `inspect` 导出 Markdown 审阅候选题目和参考评分卡，只把真正有区分度、无歧义的题目放进 `theme-eval-v1`。

---

## 7. 分阶段落地计划

### Phase 0：Pilot 闭环验证（8 个母题）
1. 选定 8 个高区分度母题：`T02`（辩证法）、`T09`（资本与996）、`T18`（景观左翼）、`T25`（性别对立）、`T32`（教育与考试）、`T35`（AI 冲击迁移）、`T39`（越界代拍板）、`T40`（高压多轮挑衅）。
2. 从 `data/weimingzi-corpus.sqlite` 为这 8 个母题召回锚点文稿，整理出 8 张母题卡放 `data/eval-themes/`。
3. 编写极简的 `scripts/weimingzi/seed-theme-eval-db.ts` 并入库到 `data/weimingzi-theme-eval.sqlite`。
4. 跑通 `build`（`--max-probes 2`，约 16 题）→ `calibrate`（拿基座模型测难度）→ `inspect` 导出 Markdown 给你人工审阅。
5. **验收标准**：80% 以上考题具有明显区分度（基座裸答暴露端水/滑坡/浅层问题，参考答案与评分卡准确无争议）。

### Phase 1：全量 40 母题与冻结 `theme-eval-v1`
1. 补齐剩余 32 张母题卡并人审确认。
2. 全量跑 `build --max-probes 2`（70–80 题）→ `calibrate` → `inspect` 100% 人工终审 → `freeze --suite theme-eval-v1 --max-easy-ratio 0.15`，冻结出 **50–60 题**（覆盖全部 40 个母题、每母题 1–2 题）的轻量广覆盖核心评测卷。
3. 以后每次训练完新模型（Base / CPT / SFT / CoT），直接一条 `evaluate` + `compare` 出量化对比报告。
