# 历史缺陷与可执行性质

本轮截止工作区 HEAD `e5ec123`，另含基线时未提交的生产代码。用 `git rev-list --count HEAD` 核对 29 个提交，其中 4 个合并提交。按 `git log --full-history --name-status`、旧测试、`9899505:docs/code-quality-remediation-validation.md` 和 `5806478:docs/design-remediation-validation-20261129.md` 归并重复修复。来源列记录修复提交，受影响的旧实现可以从该提交的父版本查找。每个编号的维护责任归对应模块。

下表给出从历史修复中独立拆出的 23 条现行规则。计数按规则，一条规则可覆盖多个提交。标为“变体”的证据由隔离副本生成，同名对照测试在未植入故障时必须成功。标为“性质”的项目有可执行生成器或有限穷举，未单独重放原始坏版本。不要将变体等同于复现旧版本。退役和待核实项单列。

| ID | 来源和模块 | 最小触发例与独立判定依据 | 入口和反证 |
| --- | --- | --- | --- |
| 01 | 6f6ccb5 凭据 | 同主机换 API 路径，缺独立密钥时禁止继承。只允许规范化后相同的根 | R fallback credentials，变体 fallback。DPO 采样和裁判配置在原工作区副本用合成密钥复现跨路径继承，当前均拒绝 |
| 02 | 6f6ccb5 公开诊断 | 任意错误 message 或 stopReason 带随机标记，公开错误不回显。401 正文不进入账本 | U public diagnostics、Pi SSE，变体 privacy |
| 03 | 6f6ccb5 发布 | 目录多出私有文件时，模拟 SDK 只能收到允许的文件。更换已核准内容后拒绝上传 | P only_allowlisted、原 test_publish_modelscope，性质 |
| 04 | 9899505 F1 所有权 | 两名写者，旧 owner 失权后不得提交。嵌套回滚只撤销内层，事务拒绝异步返回值 | R nested rollback，变体 owner |
| 05 | 9899505 F1、6789127 路径 | 输入库的硬链接、规范路径、WAL、SHM 和 journal 均不得作为输出 | R mixed generation，变体 alias |
| 06 | 9899505 F2 持久计划 | 已有一个 slot 消耗两次尝试。重复提交计划和重新关联执行后，slot、probe、预算不重置。注入失败时保留旧检查点 | E build slots，变体 slots |
| 07 | 9899505 F3 规格 | 同一规格改变键顺序不影响哈希，改变目标顺序或模型必须冲突。禁止用异规格恢复 | C evaluation settings、E calibration publishes，变体 spec |
| 08 | 9899505 F4 工具预算 | 限额为 1，重复 ID 或失败后第二次申请都不得获得额度 | C shared tool budget，变体 allowance |
| 09 | 9899505 F5 取消 | 两个 worker 中一个失败，另一个异步清理再失败。必须等待清理，停止派发，保留首错 | C cancellation drains，变体 drain |
| 10 | 6789127、5806478 R1 发布顺序 | 两个数据文件和清单共 6 个重命名前后切点。只有首个替换之前或末个替换之后能通过校验 | R faults around each rename，变体 manifest |
| 11 | 5806478 R1 消费校验 | 任一数据文件被等长替换、截断或删除，拒绝整批。原字节恢复后通过 | R mixed generation，变体 integrity |
| 12 | 6789127、5806478 R2 标定 | 1 至 3 轮任一阶段重复中断两次。新批次未齐时仍指向上个完整版本，完成后才切换，已发布结果拒绝写入 | E calibration publishes，变体 partial |
| 13 | 6789127 候选恢复 | 两道题在第一道之后中断。对任意前缀和 gold/self 历史模式只填补缺口 | E resume skips committed，变体 resume |
| 14 | 6789127、5806478 R2 评分 | 对同一已提交批次再次评分，新增调用和错误数都为零 | E resume skips committed，变体 scores |
| 15 | 5806478 R3 比较 | 基线两题 85、95，目标只有首题 95。共同题差值为 10，未评分时为 null | E resume skips committed，变体 common |
| 16 | 6789127、5806478 R4 对话筛选 | 首轮 430 字，末轮 851 字，长档完整导出必须保留两轮 | C complete dialogues，变体 lastTier |
| 17 | 同上 CoT 完整性 | 抽去任一轮或将任一 trace 换成空白，整段不得导出 | C complete dialogues，变体 missingTrace |
| 18 | 同上 Eval 配置 | 全局与 Eval 超时和思考级别冲突，读取及恢复时使用有效配置，快照无凭据 | C evaluation settings，变体 evalSettings |
| 19 | 5806478 R5 原生思考 | 在工具步骤注入 UUID，整段和展开导出均保留调用与回执，排除原生思考并计数 | C complete dialogues，变体 thought |
| 20 | 5806478 R6 训练准入 | 从合格记录单独更改 kind、importKey、mode、training_enabled、split、status。已提交 interrupted 合格记录仍可导出 | G training eligibility，变体 kind、import、mode、training、split、interrupted |
| 21 | 85c0b7f 限流 | 多个等待者中取消任意子集，再设置 429 冷却。虚拟时钟验证间隔和幸存者顺序 | R cooldown and cancellation，变体 cooldown |
| 22 | e699a2a 多 P | 同一 BV 两个分 P 加一个镜像，输入顺序互换仍同簇，精确重复只保留一份 | G multi-part，变体 parts |
| 23 | 96f0d6d 平台兼容 | 目录作为只读数据库，错误码与当前平台原生 SQLite 对齐 | R directory errors，性质。原提交修的是断言 |

## 如何复验

| 入口 | 文件 |
| --- | --- |
| C | [通用协议和 CoT 投影](../test/contracts.test.ts) |
| E | [造题、标定、评分、报告](../test/eval-recovery.test.ts) |
| G | [准入、聚类、推理标签与 SFT 状态](../test/properties.test.ts) |
| R | [事务、发布、恢复和限流](../test/recovery.test.ts) |
| U | [脱敏与用量](../test/usage.test.ts) |
| P | [Python 发布与去污染](../scripts/tests/test_properties.py) |

`npm run check` 使用固定种子。PowerShell 中用 `$env:PROPERTY_SEED='124071'` 后执行 `npm run test:properties`，最后 `Remove-Item Env:PROPERTY_SEED`。fast-check 报告种子、缩减路径与反例，可对照对应测试的 options 定位。Hypothesis 使用同一扩展种子。运行 `npm run test:mutations` 查阅 `output/bench/mutations.json`。任何控制组失败、目标代码消失或未检出都应调查。不要记录含实际语料的失败输入。

## 范围与缺口

- 上表的 23 条均有自动验证，其中 21 条有变体，另外 2 条仅有性质。额外的 blind 变体验证 CoT Writer 和 Judge 均不接收原文。当前 SFT 还生成重复 SHA、legacy、不同轮数及只有完成调用的材料，独立计算进度并拦截正文读取。教材验证宿主计算与非法依赖，CPT 验证跨簇留出，DPO 验证推理标签、双向判断和续跑。它们都不抬高历史缺陷的覆盖数字。
- 退役的三类旧入口包括旧库迁移脚本、主库直连 Eval 的导入流程、历史手工划分表。可参照 `599eb83`、`6358670` 和当前 AGENTS.md。保留现有导出策略中的 split 资格检查。旧路径的替代保证由独立灌库测试、临时库、路径保护、隐私和留出测试承担。
- 仍须核对的范围包括历史 Magpie 子进程的每种取消时序、旧日志与归档迁移的全部输出字段、发布平台外部事故记录。可见的合并记录有 PR #1 至 #3，未取得独立完整的 Issue、PR 讨论及事故台账，不能由搜索空结果推断从未有其他缺陷。现有导入修订、跨版本分 P 合并、冻结守卫保留原集成回归，尚未穷举所有历史库组合。
- 旧版与当前版运行依赖可能不同。当前清单提供的是现行规则和破坏它们的证据，未逐一运行全部历史父提交。新增缺陷应记录具体修复提交、失败输入、应保持的规则和可重放证据。

## PR #4 新增回归用例

以下用例以 `790baa9` 为修复前基线，独立于历史缺陷统计。运行 `npm run test:properties` 可重放。跨流水线、Profile、训练集、验证集和评测集共用视频来源是允许的。文件路径保护只防止写入时破坏其他文件。

| 编号 | 最小反例 | 必须保持的行为与可执行证据 |
| --- | --- | --- |
| 01 | DPO 验证文件指向训练文件、清单或 SQLite 日志 | [写前拒绝路径冲突并保留原文件](../test/dpo.test.ts#L409) |
| 02 | 普通续跑把入选分数从 70 提到 90 | [两种续跑均须校验筛选快照](../test/dpo.test.ts#L246) |
| 03 | 采样失败或裁判中断后使用同一 ID 补齐 | [采样](../test/dpo.test.ts#L502)与[裁判](../test/dpo.test.ts#L308)均更新完成时间并清除旧错误 |
| 04 | 混合输出指向原语料的硬链接或其他输出 | [拒绝写入并逐字节保留已有文件](../scripts/tests/test_mix_replay_corpus.py#L16) |
| 05 | 显式指定不存在的 heldout 文件 | [发布前报告文件缺失](../scripts/tests/test_mix_replay_corpus.py#L16) |
| 06 | 以不存在的裁判编号 999999 生成审阅稿或训练文件 | [拒绝请求并保留旧产物](../test/dpo.test.ts#L402) |
| 07 | 一次明确胜出，反向给出获胜方却标记平局 | [拒绝矛盾判定](../test/properties.test.ts#L210)，[历史错误结果须重判](../test/dpo.test.ts#L452) |
| 08 | 插入两个采样序号后更新前一个 | [返回前一个序号的实际行 ID，记录数不变](../test/dpo.test.ts#L568) |

## 独立 SFT 生产流程

- 同一材料用不同出题规则生成相同题干，两个组合各自有进度且切回时不重复请求。见[组合与来源测试](../test/sft-production.test.ts#L111)。
- 审核时中断，续跑沿用已完成的回答。见[续跑测试](../test/sft-production.test.ts#L148)。
- 上游未报告缓存信息与明确报告零命中必须区分。见[分片响应与加权统计](../test/sft-production.test.ts#L210)。

## 数据集制作流程回归

- [非流式计量](../test/usage.test.ts) 对三种缓存字段和缺失情况使用同一个生成值，核对命中、未命中、覆盖率与缺失价格处理。
- [SFT 与下游](../test/sft-production.test.ts) 检查通过两次但只交付一次的成本、仅复审、返工后的历史、CoT 多轮导出、DPO 预览不建表和重复导入。

以下反例由 `npm run test:properties` 和常规测试共同执行，均使用合成数据。

| 最小反例 | 验收条件 |
| --- | --- |
| 输出占用尚未创建的 SQLite 日志文件名或将其用作父目录，或 DPO 目标库是源库的硬链接 | [写前拒绝冲突，源库逐字节不变](../test/dataset-paths.test.ts) |
| 复审只允许作答一次，返工后审核调用失败 | [旧答不占次数，续跑只补审核](../test/sft-production.test.ts#L422) |
| 复审输入含未处理或全部淘汰的材料，以别名检查历史调用 | [待办排除无关材料，审计保留实际名称及摘要](../test/sft-production.test.ts#L451) |
| CoT 组合 A 通过、B 淘汰，或补写后对 SFT 原样复审 | [随批导出只合并同组合结果，指定历史补写批次仍可取回原轮次](../test/cot-combination.test.ts) |
| 复用 DPO 裁判批次时只更换比较规则 | [拒绝更改原记录，新批次用原采样独立初筛和双向比较](../test/dpo.test.ts#L272) |
| DPO 调整配对阈值后重判中断 | [拒绝复核或导出残留的旧裁决，重判完成后可交付](../test/dpo.test.ts#L326) |
| DPO 交付校验与读取之间另一连接完成重判 | [本次交付使用同一快照，下次读取新结果](../test/dpo.test.ts#L390) |
| CoT 零待办重导或审阅文件指向写锁及其日志 | [零调用且锁库不变](../test/cot-combination.test.ts#L148) |
| CPT 切换分层规则只处理一份材料，或切换综合规则后再切回 | [后续制作不混用分层判断，两套综合结果分别恢复和导出](../test/cpt-pipeline.test.ts) |
| CPT 重新分层将综合来源降级或淘汰全部记录 | [旧综合稿不再占用主题，空结果保留原文件和清单](../test/cpt-pipeline.test.ts#L806) |
| Eval 冻结后清单发布失败、题库新增题目，或旧卷缺少角色快照 | [按版本重导字节一致，摘要异常时保留原文件](../test/eval-store-and-make.test.ts) |
