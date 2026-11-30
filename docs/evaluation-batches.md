# 评测库迁移、批次续跑与报告比较

本文面向使用 `npm run dm -- eval` 的操作者，说明评测库 Schema v5 的显式迁移、标定和批卷批次，以及正式报告的取数口径。领域术语见[术语表](../GLOSSARY.md)，完整流水线见[独立评测库设计](eval-probe-pipeline.md)。本文以当前实现为准；[第二轮代码质量修复方案](code-quality-remediation-plan-20261129.md)中的建议名称不作为 CLI 或存储契约。

所有示例中的数据库路径、套卷名、候选名、模型名和数字 ID 都是占位数据，由用户替换后自行执行。编写本文期间没有执行生产迁移，也没有调用真实模型。

## 1. 从 v3/v4 显式迁移至 v5

新建评测库使用 v5。已有 v3/v4 评测库继续支持只读 `report`、`compare`、`inspect` 和 `suites`；写入前须执行显式迁移。打开 Store 不会自动升级旧库。主库不随此次评测库迁移升级。

先停止使用该评测库的 writer，检查 dry-run 报告，再选择唯一的新备份路径执行迁移：

```powershell
# 在临时快照上演练迁移，源库版本和业务数据保持原样
npm run dm -- eval migrate --eval-db data/example-eval.sqlite --dry-run

# 检查报告后，由用户执行；已有备份文件不会被覆盖
npm run dm -- eval migrate --eval-db data/example-eval.sqlite --backup backups/example-eval-before-v5.sqlite
```

迁移通过数据库写会话取得所有权，活跃写任务会阻止迁移。SQLite backup 生成包含已提交 WAL 内容的迁移前快照；不要以简单复制正在使用的主数据库文件代替这份快照。省略 `--backup` 时会自动生成带原版本和随机标识的备份路径，报告中的 `backupPath` 给出实际位置。`--backup-path` 是同义选项，与 `--backup` 二选一。

v3 库顺序执行 v3 → v4 → v5，使用同一份迁移前备份；正式升级在单个事务中完成。失败时事务回滚，迁移前备份保留。已经是 v5 时返回 `migrated: false`，不会再生成迁移备份。dry-run 返回的 `migrated: true` 表示临时副本完成了演练，源库仍保持原版本，`backupPath` 为 `null`。

核对报告中的：

- `fromVersion`、`toVersion`、`dryRun`、`migrated` 与 `backupPath`。
- `before` / `after` 的表计数、`legacyDataSha256`、冻结套卷的摘要及 manifest；迁移验证旧业务行和冻结内容保持一致。
- `integrityCheck` 为 `["ok"]`，`foreignKeyViolations` 为空。
- `legacy` 的旧造题计划缺口，以及 `legacyUnverified` 的历史标定数、评分数、`probeIds` 和 `evalRunIds`，据此安排后续验证。

v5 新增 `evaluation_batches`、`evaluation_batch_results` 和 `evaluation_batch_state`，保留旧标定、旧评分及调用日志。历史结果缺少完整规格时标为 `legacy_unverified`，不会根据模型名、记录顺序或已有预测自动推断为可信批次。旧标定难度可作历史展示；新冻结需要完成可验证的新标定。旧评测缺少完整选题规格时保持只读，使用 `--parent-run` 创建关联的新评测，而非为旧运行补造规格。

### 离线回滚

回滚须同时恢复旧代码与原始迁移前备份：

1. 停止全部 writer，并保留 v5 数据库及其升级后新增数据。
2. 从迁移报告的 `backupPath` 恢复为独立数据库文件，核对它属于本次迁移前版本。
3. 切换到兼容该备份版本的旧代码，并显式指向恢复文件；恢复文件应置于没有遗留同名 `-wal` / `-shm` 的独立位置。
4. 先作只读检查，再恢复写任务。

不要仅修改 `schema_version` 来回退，也不要让旧代码写入 v5 数据库。升级后的新增批次不会自动合并回旧库；保留 v5 文件供后续核对。

## 2. 区分三种恢复身份

| 选项 | 身份 | 恢复内容 |
| --- | --- | --- |
| `evaluate --resume-run <runId>` | 候选模型评测运行 | 在原评测规格下补候选作答，随后进入批卷 |
| `evaluate --resume-grade <batchId>` | 批卷批次 | 只补该批次尚未完成的批卷，复用已有候选预测 |
| `make --resume-calibration <batchId>` | 单道考题的标定批次 | 只补裸答/评分检查点，不重新导入材料或造题 |

运行 ID 与批次 ID 分别属于各自的身份空间，不能互换。`--resume-build` 恢复造题计划，也与上述三者不同。

```powershell
# 补候选作答，再批卷；套卷与候选须对应原运行
npm run dm -- eval evaluate --eval-db data/example-eval.sqlite --suite example-v1 --candidate example-sft --resume-run 12

# 仅恢复批卷；保留 suite/candidate 身份，省略候选作答行为覆盖
npm run dm -- eval evaluate --eval-db data/example-eval.sqlite --suite example-v1 --candidate example-sft --resume-grade 34 --concurrency 2

# 仅恢复标定；make 仍需有效主库路径，--no-freeze 表示完成后暂不冻结
npm run dm -- eval make --eval-db data/example-eval.sqlite --main-db data/example-main.sqlite --resume-calibration 56 --no-freeze
```

显式恢复批卷时，不要同时传入候选模型、endpoint、历史模式、temperature、maxTokens、limit、parent-run 或系统提示词覆盖。若还传 `--resume-run`，它必须属于该批卷批次对应的运行。显式恢复标定与 `--rebuild` / `--resume-build` 互斥。续跑与放弃同一类批次也互斥。

## 3. 复用、续跑与更换规格

同一考题或同一评测运行最多有一个待完成批次。`pending` 指针也可能指向状态为 `running`、`failed` 或 `interrupted` 的批次，均表示这份逻辑批次尚未发布完成。

默认行为：

- 有同规格待完成批次时继续它，只补缺失步骤；当前解析出的规格或输入不同，在模型调用前报冲突，并给出批次身份。
- 无待完成批次且有有效完整批次时复用。重新恢复已完整批次不会重复调用模型。
- `--recalibrate` / `--regrade` 请求新批次；若已有待完成批次，仍先恢复它。这两个开关不会静默丢弃未完成工作。

更换模型、提示词、Skill 或其他行为规格时，先显式放弃未完成批次，再以新规格和重新标定/批卷开关执行。放弃记录保留为 `abandoned`，不删除历史结果：

```powershell
# 放弃旧批卷批次，复用所属候选预测，以当前新裁判规格重新批卷
npm run dm -- eval evaluate --eval-db data/example-eval.sqlite --suite example-v1 --candidate example-sft --abandon-grade 34 --regrade --grader-model NEW_GRADER_MODEL

# 放弃旧标定批次，以新模型规格重新标定这道既有考题
npm run dm -- eval make --eval-db data/example-eval.sqlite --main-db data/example-main.sqlite --abandon-calibration 56 --recalibrate --bare-model NEW_BARE_MODEL --grader-model NEW_GRADER_MODEL --no-freeze
```

省略重新标定/批卷开关时，放弃后可复用仍有效的旧完整批次。没有旧完整批次时则按当前规格开始新批次。放弃标定批次的显式操作同样复用既有考题，不重新导入或造题。

### 哪些配置固定，哪些可以调整

标定固定裸答和裁判的模型、endpoint、有效 `maxTokens`、`contextWindow`、`thinkingLevel`、角色推理强度、提示词和 Skill 快照、评分契约以及目标对话轮与输入指纹。批卷固定相应裁判规格、目标预测集合及输入指纹。候选评测运行还固定冻结套卷、选题范围、历史模式和候选作答条件。

显式恢复从保存的规格重建 runner。当前环境用于补充相同规范化 API 根地址的凭据和操作参数，认证密钥不入批次规格。timeout、并发、调用重试次数和重试间隔可调整；新的环境行为配置不会覆盖保存的模型、endpoint、token 限额或推理强度。显式指定冲突模型会报错；隐式续跑按当前配置形成的规格与 pending 不同也会报错。不要用更改环境变量的方式让一份批次混用两种行为。

新建批次时，`EVAL_LLM_TIMEOUT_MS` / `EVAL_LLM_THINKING_LEVEL` 优先于全局同名配置，未设置时回退全局值；全局按角色的 thinking 覆盖仍保持其优先级。显式空字符串按配置错误处理。已保存批次的行为仍按原规格恢复，timeout 则读取当前操作配置。具体恢复逻辑见[批次规格](../src/eval/batch-spec.ts)。

## 4. 状态、回执与冻结

批次状态为 `pending`、`running`、`failed`、`interrupted`、`completed` 或 `abandoned`。完整批次的规格与结果不可修改；新批次独立保存步骤，全部目标完成且输入指纹仍一致后才发布有效指针。

CLI JSON 的字段按阶段读取，不要把本次进程状态当成全部历史成绩：

| 输出 | 关键字段与含义 |
| --- | --- |
| `make.calibrate` | `batches` 列出各 `probeId`、`batchId`、`status`、`reused`、`remaining`、`publishedBatchId`；顶层 `reused` / `remaining` 汇总这些批次的完整评分轮数/缺口 |
| `evaluate.grade` | `batchId` / `status` 标明本次批次；`gradedTurns` 为本次新增，`skippedAlreadyGraded` 为已完成并复用，`remaining` 为尚缺评分的目标预测数，`errors` 为本次错误 |
| 发布身份 | `publishedBatchId` 标明当前有效完整批次；它可能与正在重跑的 `batchId` 不同，也可能为 `null` |
| 报告 | `gradingStatus`、`gradingBatch`、`pendingGradingBatch` 同时表达来源可信度、有效已发布规格和待完成新批次；完整元数据包含目标、规格/输入哈希、状态与时间 |

`remaining` 统计尚缺完整评分的轮次或预测，不是预计 HTTP 调用次数。标定的一轮分为裸答和评分两个检查点：裸答已持久化、评分失败时只补评分。已保存的有效原始输出可在重启后继续解析；非法输出保留诊断记录，重试会重新调用。

已有旧完整批次时，新批次失败或中断不会覆盖旧结果，也不会把新旧成绩混算。首批批卷未完成时，`evaluate.grade.meanTurnScore` 与 `turnBehaviorPassRate` 为 `null`，`publishedBatchId` 为空，报告标为 `unavailable`。此时报告 JSON 的 `meanItemScore`、`meanTurnScore`、`itemBehaviorPassRate`、`turnBehaviorPassRate`、`hallucinationRate`、`meanStyle` 均为 `null`，Markdown 显示 `-`；已发布批次因输入变化失效且无其他有效发布结果时也如此。标定或批卷仍有错误/缺口时 CLI 返回非零，保存的批次可继续恢复。

待完成的新标定会阻止相关考题冻结，即便旧完整标定仍保留。`--allow-uncalibrated`、`--allow-active-runs` 不绕过该约束。完成新标定，或显式放弃 pending 后恢复使用旧有效标定，再冻结。新冻结 manifest 记录采用的标定批次 ID 与规格哈希；既有冻结套卷内容和摘要保持原样。

已提交的成功步骤不会重复调用。远端已完成但进程在本地保存回执前中断时，恢复会将其视为未完成，远端调用可能重做。本地检查点与发布去重不等于远端调用恰好一次。

## 5. 正式报告与成对比较

```powershell
# 指定运行输出，避免默认选择最近有评分历史或 pending 的运行
npm run dm -- eval report --eval-db data/example-eval.sqlite --runs 12,13 --out output/eval/example-report.md --json-out output/eval/example-report.json

# 同一冻结套卷内比较两个候选
npm run dm -- eval compare --eval-db data/example-eval.sqlite --suites example-v1 --baseline example-base --target example-sft --out output/eval/example-compare.md
```

默认自动选择运行时，同一套卷/候选仅在候选行为规格与裁判条件一致时选取最大 run ID。多个历史模式、提示词、采样、选题或裁判条件存在歧义时返回 `comparison_selection_ambiguous`，应使用 `--runs` 固定运行；固定多个同名候选运行只作展示时允许，参与基线比较时仍需消除重复。Markdown 与 JSON 均展示实际候选条件，候选模型本身不同不妨碍成对比较。

正式新成绩只读取已完整发布且输入仍匹配的批卷批次。预测内容或输入发生变化后，旧批次会失效，不因 prediction ID 相同而复用成绩。报告同时呈现待完成批次；尚未发布的评分不会加入旧批次统计。`legacy_unverified` 成绩仅供历史展示，不参与正式成对比较。

单模型统计区分 `suiteTotalItems` / `suiteTotalTurns`（整卷规模）与 `totalItems` / `totalTurns`（本次固定选题范围）。旧运行缺少选题规格时，范围字段为 `null`、`selectionStatus` 为 `legacy_unknown`；不会从预测记录倒推完整范围。一道题只有全部预期轮次都有合法成功预测和有效评分，才计入 `completeScoredItems`；部分评分题由 `partialScoredItems` 单独记录，不进入完整题指标。

成对比较使用同一冻结套卷内双方共同完整评分的 suite item ID 交集。胜/平/负、题均分差、题级行为通过率差与轮级幻觉率差都从这一个交集重新计算，不能用双方各自全量均值相减。报告列出各自完整题数、被排除的部分评分题数和 `sharedItems`。例如基线仅 q1=90，目标 q1=90、q2=10，共同题集只有 q1，题均分差为 0。逐题分差大于 1 计胜、小于 -1 计负，其余计平。

| 条件 | 比较结果 |
| --- | --- |
| `historyMode` 不同 | 抛出 `comparison_spec_conflict`，即使启用裁判差异研究选项也不跨历史口径比较 |
| 缺少完整选题规格 | `legacy_spec_incomplete`，仅展示历史成绩 |
| 缺少可验证有效完整批卷批次 | `grading_unavailable` |
| 裁判规格哈希不同 | 默认 `grading_spec_conflict` |
| 无共同完整题 | `no_common_complete_items`，三项差值为 `null`，胜/平/负均为 0 |
| 有共同完整题且规格满足条件 | `comparable` |

需要研究裁判变化时，显式加 `--allow-grader-mismatch`：

```powershell
npm run dm -- eval compare --eval-db data/example-eval.sqlite --suites example-v1 --baseline example-base --target example-sft --allow-grader-mismatch
```

该选项保留 `graderSpecMismatch` 标记，并在 Markdown 中说明研究性口径；差值包含裁判变化的影响。它只放宽裁判规格差异，不放宽完整批次、有效输入、已知选题范围、共同完整题或历史模式要求。模型、endpoint、作答条件和选题范围可通过 JSON 的 `evaluationSpec` 核对，裁判条件通过 `gradingBatch.spec` 核对。

实现依据：[CLI 参数](../src/cli/eval.ts)、[工作流](../src/eval/workflows.ts)、[标定恢复](../src/eval/calibration-workflow.ts)、[报告聚合](../src/eval/report.ts)、[迁移](../src/eval/store/migration.ts)。
