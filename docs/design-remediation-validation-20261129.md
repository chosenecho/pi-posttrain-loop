# 设计修复实施与本地验收记录

验收日期：2026-11-29。环境：Windows、Node.js v24.16.0、Python 3.12.10。对应[设计修复方案](design-remediation-plan-20261129.md)。

本轮完成工程阶段一 R1–R6 与必要的 R7。现有修复分支 `dsh-10c544c6-941b@96f0d6d` 的文件改动引入 `main@9899505` 工作树，再补齐统一资格、工具思考投影、文件发布及比较选择规则。未创建 commit 或 push；未迁移生产数据库、调用真实外部模型或执行训练。Pi 集成测试使用本地 loopback 服务。

## 已落地行为

| 项目 | 实现结果 | 主要证据 |
| --- | --- | --- |
| R1 路径与文件发布 | 写入前统一检查主库、评测输入、SQLite 伴随文件及输出冲突；默认 manifest sidecar；暂存/hash 校验后逐文件替换，manifest 最后发布；提供校验命令 | [路径规划](../src/shared/output-plan.ts)、[发布模块](../src/shared/output-publication.ts)、[路径测试](../test/output-plan-workflow.test.ts)、[别名测试](../test/output-plan-aliases.test.ts)、[故障测试](../test/output-publication.test.ts) |
| R2 不可变评测批次 | 标定/批卷固定规格和输入；原始回执与解析检查点；完整批次事务切换发布指针；失败重批不混入旧成绩 | [批次规格](../src/eval/batch-spec.ts)、[批次仓储](../src/eval/store/batch-repo.ts)、[标定恢复](../test/calibration-batch-resume.test.ts)、[批卷恢复](../test/grading-batch-resume.test.ts) |
| R3 比较口径 | 全部成对差值来自共同完整题集；无可信成绩为 null；裁判/历史条件检查；默认选择歧义时报错；报告展示候选条件 | [报告](../src/eval/report.ts)、[比较测试](../test/eval-report-comparison.test.ts)、[选择测试](../test/eval-report-selection.test.ts) |
| R4 完整性与配置 | 整段先取齐对话再筛末轮档位，检查连续轮次和全部合格 trace；评测独立 timeout/thinking 到达真实 adapter | [完整导出测试](../test/reasoning-complete-export.test.ts)、[配置测试](../test/eval-config.test.ts) |
| R5 工具前思考 | 正式 CoT 固定 omit 原生 preCallThought，保留参数/回执与审计；reviewed-only 缺值不回退；manifest 记录投影版本和计数 | [工具格式器](../src/shared/tool-schema.ts)、[训练投影](../src/reasoning/export.ts)、[策略测试](../test/tool-thought-policy.test.ts) |
| R6 正式训练资格 | synth/CoT 独立及附带出口共用资格和跨库检查；显式 run 不绕过；缺持久分区报错；review/DPO 明确产物类型 | [纯策略](../src/synth/training-export-policy.ts)、[跨库检查](../src/synth/eval-guard.ts)、[资格回归](../test/training-export-policy.test.ts) |
| R7 维护位置 | 路径发布、训练资格、批次规格与发布规则集中；store 保持 SQL 所有权，shared 不反向依赖业务域 | [架构守卫](../test/architecture.test.ts)、[架构说明](architecture.md) |

正式 CoT 的 `inline` / `reasoning_content`、按轮展开 / 完整对话四种组合采用同一工具思考策略。运行状态使用真实的 completed、training_enabled、import_key、config.mode 字段，不虚构 live 或 ready 数据库列。

## 最终检查

最终 `npm run check` 退出码 0：

- `tsc --noEmit`：通过。
- TypeScript：431 项，428 通过、0 失败、3 跳过。
- Python 数据集校验：20 项全部通过。
- Python 发布校验：22 项，21 通过、1 跳过。
- 跳过原因：当前 Windows 账户创建文件符号链接夹具时 EPERM。已有硬链接、junction、Windows 大小写、保留设备名与 NTFS stream 等测试通过；不把跳过项记为通过。
- `git diff --check`：通过。

原始本地日志：[最终完整检查](../.archify/design-remediation-final-check.log)；便于读取的 UTF-8 版本：[检查结果](../.archify/design-remediation-final-check-readable.log)。这两个日志位于本地忽略目录，持久验收结论以本页为准。CLI 的 judge / CoT export 帮助已核对，并写明 eval-db、默认 manifest 和正式导出策略。

新增的[校验命令](../scripts/verify-output-publication.mjs)由独立子进程回归验证：完整集合退出 0；同长度内容替换退出 1；损坏 manifest 退出 1。命令不依赖终端内联 JavaScript 引号转义：

```powershell
npm run verify:publication -- output/train.jsonl.manifest.json
```

## 故障与恢复演练

[发布故障测试](../test/output-publication.test.ts)使用真实临时目录验证：暂存失败不动旧文件、部分 rename 后不发布新 manifest、旧 manifest 对混合版本校验失败、取消与临时文件清理、路径重复、内容替换/截断/缺失。相同路径覆盖不承诺保留上一套可用文件；需要保留旧版本时使用独立版本目录，见[发布手册](training-output-publication.md)。

[标定进程恢复](../test/batch-process-recovery.test.ts)与[批卷进程恢复](../test/grading-process-recovery.test.ts)在多个回执、评分和发布检查点强制结束子进程，再验证恢复与旧发布成绩。远端已完成、本地未提交回执时仍可能重复请求，不承诺远端 exactly-once。

[v5 迁移测试](../test/eval-migration-v5.test.ts)覆盖：v4 dry-run 不改原库；v3/v4 发布失败回滚整个迁移；迁移前备份保留原版本与业务数据；成功迁移后把备份复制到独立新路径恢复，包含 WAL 中已提交数据，核对版本、业务行、integrity_check 与 foreign_key_check。历史标定维持 legacy_unverified，不补造可信批次。

额外修正了发布后的进度回调异常：不再尝试把 completed 标定批次改成 failed，从而避免 batch_immutable 掩盖回调错误；已发布成绩保留。

首轮集成检查暴露的资格夹具差异和 judge 写入缺分区已修复；最终全量检查覆盖这些修复后的代码。早期失败日志不作为最终通过证据。

## 已知边界与后续阶段

- 文件发布的 SIGKILL/主机断电窗口、目录元数据持久性、磁盘满和备份 I/O 中断未做系统级故障演练；普通异常清理不代表强杀时 finally 会执行。残留临时文件没有提交身份。
- SQLite 迁移故障注入使用 SQL trigger；本轮完成本地合成库恢复，未进行生产规模迁移或实际业务库恢复。
- 两库检查是独立只读快照，manifest 明确标记一致性口径；不抵抗外部进程在路径校验后恶意替换文件。
- 报告阶段一提供正确点估计；按 videoKey 聚类的配对 bootstrap 区间仍属于阶段二。跨视频语义近重复留出、独立裁判/人工抽检、answer-only/回溯 CoT/前向 CoT 消融与 DPO 闭环仍按方案后续阶段执行。
- 本轮工程检查证明导出和评测契约，不证明 CoT 补写能提高模型能力或降低幻觉。
