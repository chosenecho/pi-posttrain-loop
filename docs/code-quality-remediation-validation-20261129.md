# 第二轮代码质量修复验收记录

日期：2026-11-29。代码基线：`9899505`。对应[修复方案](code-quality-remediation-plan-20261129.md)。

R1–R6 已实现，并通过本地全量检查。本记录对应提交前的本地验收；验收未迁移生产数据库、发布数据集或调用真实外部模型。测试使用临时 SQLite、假 runner、loopback HTTP 和真实子进程中断；生产切换仍须按[批次操作说明](evaluation-batches.md)执行显式迁移。

## 1. 验收结果

环境为 Windows、Node.js v24.16.0，使用项目锁定的 Pi SDK 1.6.0。

| 检查 | 结果 |
| --- | --- |
| `npm run check` | 通过，退出码 0 |
| TypeScript 类型检查 | `tsc --noEmit` 通过 |
| TypeScript 测试 | 383 项：380 通过、3 跳过、0 失败 |
| Python 测试第一组 | 20 项全部通过 |
| Python 测试第二组 | 22 项：21 通过、1 跳过、0 失败 |
| 架构检查 | 无循环依赖，SQL 访问与领域边界检查通过 |
| Git 补丁空白检查 | `git diff --check` 通过 |

TypeScript 三项跳过均因本机创建文件符号链接返回 `EPERM`：既有评测库路径保护一项，以及新增 synth / reasoning 数据库符号链接保护两项。Python 一项跳过也由 Windows 符号链接权限导致。硬链接、父目录 junction、尚不存在的目标及 Windows 数据流别名用例已实际执行。Unix 专属路径分支仍需由相应平台 CI 验证。

本地完整执行日志位于忽略目录中的 [final-check.log](../output/quality-remediation-20261129/final-check.log)；该文件不进入 Git。测试源和下列回归文件提供可重复验证的依据。

## 2. 六项修复与回归依据

### R1：写入前校验完整输出计划

共享[输出计划](../src/shared/output-plan.ts)在首次写入前比较全部输出、数据库及 WAL/SHM 伴随文件、实际受保护输入的身份。synth 导出、reasoning 审阅稿/导出及带输出的 backfill 入口均接入预检。冲突使用稳定错误码 `output_path_conflict`。

校验覆盖规范路径、realpath、硬链接和最近存在的父目录；Windows 额外阻断 NTFS 数据流路径和保留设备路径。独立复核曾证实 `train.jsonl` 与尚不存在的 `train.jsonl::$DATA` 会覆盖同一文件，现已补充失败回归并修复。

回归见[工作流预检测试](../test/output-plan-workflow.test.ts)及[路径别名测试](../test/output-plan-aliases.test.ts)。冲突场景验证数据库、已有输出不变，尚未创建的输出和业务写入保持为空；带模型调用的入口验证调用次数为零。

### R2：成对比较使用共同完整题集

[报告聚合](../src/eval/report.ts)将整卷规模、本次不可变选题范围和完整评分题数分开。题目须具备全部预期轮次的成功预测及有效评分，才进入正式题级指标。

成对比较的胜/平/负、题均分差、行为通过率差及幻觉率差均从双方共同完整 suite item ID 交集重新计算。无交集时差值为 `null`；历史模式不同直接报 `comparison_spec_conflict`。裁判规格不同默认不可比较；研究选项 `--allow-grader-mismatch` 保留差异标记。

报告只读取完整发布且输入指纹仍有效的批次。首次未完成或已发布结果失效时，六项正式指标为 `null`；`legacy_unverified` 数值仅作历史展示。新批次待完成时仍可展示上一完整结果，并附带 pending 元数据。

回归见[报告比较测试](../test/eval-report-comparison.test.ts)。旧集成测试的比较双方已统一为 self 历史，另保留默认 gold 和 self 消息串接验证，未放宽比较契约。

### R3：完整对话按最后一轮答案筛选档位

[reasoning 导出](../src/reasoning/export.ts)先取得完整对话，再根据最后一轮答案长度选档；要求轮次连续为 `1..turnCount`，并且每轮均有合格且非空的轨迹。缺轮或轨迹不完整时跳过整段，避免生成断裂上下文。逐轮扩展模式保持原有含义。

结果与 manifest 增加 `skippedTierDialogues`、`skippedIncompleteDialogues`。CLI 帮助与[导出说明](reasoning-design.md)同步描述选择语义和计数。

回归见[完整对话导出测试](../test/reasoning-complete-export.test.ts)。

### R4：标定批次、恢复与冻结

[标定执行](../src/eval/calibrate.ts)、[工作流恢复](../src/eval/calibration-workflow.ts)和[冻结](../src/eval/suite-freeze.ts)使用不可变规格、逐轮裸答/评分检查点及原子发布。规格固定模型行为、提示词、Skill 和输入指纹；公共底层接口与 CLI 工作流均在调用前检查显式恢复的规格冲突。

旧完整标定在新批次未完成时保留；任何 pending 标定都阻止冻结，允许活动任务或未标定题目的开关不会绕过该约束。放弃失败的新批次后，可在没有模型凭据的情况下复用上一有效完整标定。inspect 显示已发布标定与待完成状态。

无完整可验证规格的历史标定保留为 `legacy_unverified`，新冻结不会将已有难度标签视为可信来源。

回归见[标定恢复测试](../test/calibration-batch-resume.test.ts)、[进程恢复测试](../test/batch-process-recovery.test.ts)和[HTTP/CLI 工作流测试](../test/batch-workflow-http.test.ts)。

### R5：批卷批次、正式统计与恢复

[批卷执行](../src/eval/eval-grader.ts)分别保存原始回执与解析后评分；新批次覆盖全部目标并再次通过输入校验后，才切换正式发布指针。失败或中断期间没有新旧裁判成绩混算。

`--resume-grade` 复用已有候选预测并恢复保存的裁判行为；`--abandon-grade` 也按所属运行执行，避免重新调用候选模型。已完成批次可零调用恢复。候选预测全部失败时，返回 `unavailable`、空正式指标及诊断报告，无需先构造裁判 runner；CLI 返回非零。

非法模型输出被标记并可重试，避免永久复用非法回执。中断时已保存但尚未解析的非法回执，也不会消耗一次新的模型调用预算。

回归见[批卷恢复测试](../test/grading-batch-resume.test.ts)、[批卷真实进程恢复测试](../test/grading-process-recovery.test.ts)和[HTTP/CLI 工作流测试](../test/batch-workflow-http.test.ts)。

### R6：评测专用配置传入真实 adapter

[Pi 配置](../src/shared/pi-runner.ts)使用 `EVAL_LLM_TIMEOUT_MS` 与 `EVAL_LLM_THINKING_LEVEL` 覆盖全局值，未设置时回退。显式空字符串仍报错；已有角色推理强度优先级和同根地址凭据继承约束保持一致。

[批次行为快照](../src/eval/batch-spec.ts)保存 endpoint、模型、token/context 限额及推理强度，排除凭据。显式恢复固定保存的行为，同时使用当前同根地址凭据和当前超时；并发和重试也可调整。

回归见[评测配置测试](../test/eval-config.test.ts)、[行为快照测试](../test/batch-spec.test.ts)及[HTTP/CLI 工作流测试](../test/batch-workflow-http.test.ts)。loopback 请求实际验证裁判模型、输出 token 配置、off 强度、凭据轮换及专用超时；SDK 仍可能根据上下文容量调整实际输出预算。

## 3. v5 存储与迁移验证

[批次仓储](../src/eval/store/batch-repo.ts)新增三张通用表：`evaluation_batches`、`evaluation_batch_results`、`evaluation_batch_state`。通过写会话所有权、不可变完整批次、唯一 pending 指针、规范化规格 SHA256、完整输入指纹和短事务维护一致性。

[显式迁移](../src/eval/store/migration.ts)支持 v3 → v4 → v5 和 v4 → v5。旧库支持只读查询；写操作不会隐式升级。正式迁移先生成包含已提交 WAL 的快照，再在单个事务中升级，并校验旧行计数、摘要、冻结内容、完整性及外键。历史标定/评分保留原行，不推断可信规格。

回归见[批次存储测试](../test/eval-batches.test.ts)、[v5 迁移测试](../test/eval-migration-v5.test.ts)及[原迁移回归](../test/eval-migration.test.ts)。v3 和 v4 在发布版本 5 时触发失败，均验证整事务回滚、源版本保持不变且迁移前备份保留；原 v3 → v4 中途失败回归也保留。

## 4. 进程故障验证与限制

真实子进程测试覆盖标定 7 个、批卷 6 个故障点，包括原始回执已提交但尚未解析、部分评分已提交、全部评分完成、发布前、发布后及事务发布失败。测试确认子进程实际到达对应检查点后再强制终止；重新打开数据库后恢复同一批次，验证有效步骤不重复调用、旧结果保留以及发布指针与难度更新的事务一致性。

本轮验收仍保留以下边界：

- 本地回执落库前进程中断时，远端可能已经完成调用；恢复可能重复该次远端调用，不承诺远端恰好一次。
- 路径预检与写入之间仍存在外部进程替换路径的时间窗口；多输出文件未实现跨文件原子提交。
- Windows 本机验证不能替代 Unix CI，跳过的符号链接场景仍需相应权限环境复验。
- 未进行生产迁移、实际模型效果评估或数据发布。Schema v5 的生产切换和离线回滚步骤见[操作文档](evaluation-batches.md)。

C1 发布脚本兼容边界和 M1 编排复杂度整理保留为独立后续工作，不计入本轮 R1–R6 的完成范围。
