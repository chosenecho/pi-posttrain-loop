# 语料与存储

## 来源如何进入工作库

[Ingest](../../src/ingest/)校验并解包发布材料，按来源聚类和去重。`clean` 用分类、可用性和排除原因标记材料，保留原文。发布缓存位于 `data/releases/`。

[材料适配器](../../scripts/weimingzi/prepare-materials.ts)按讲座组织可用材料，保留分段与来源。各 `seed-*-db.ts` 脚本负责将输入准备到目标库。业务运行时从自己的库读取，不临时扫描原始目录或跨库拼接正文。

| 默认位置（相对 `data/`） | 输入与用途 |
| --- | --- |
| `weimingzi-corpus.sqlite` | 中立语料底库，保留原文、来源、聚类和清洗结果 |
| `weimingzi-cpt.sqlite` | 从底库准备材料，记录分层、改写、综合及导出 |
| `sft-production.sqlite` | 新版 SFT 按组合保存对话。CoT 在同库保存推理，DPO 只读抽取通过的对话轮次 |
| `weimingzi-sft-cot.sqlite` | SFT 保存材料和问答，CoT 复用问答并记录推理审核 |
| `weimingzi-dpo.sqlite` | [独立脚本](../../scripts/weimingzi/seed-dpo-db.ts)只读抽取符合条件的无工具对话轮次，采样、筛选和配对在 DPO 库进行 |
| `weimingzi-eval.sqlite` | 由底库准备 `source_materials`，保存题目、标定批次和冻结套卷 |

[路径定义](../../src/shared/paths.ts)也包含教材快照与工作库。教材和工程计算的后续设计待定。

新版 [问答读取逻辑](../../src/sft/production/turns.ts) 用来源、组合和完整对话标识结果，再按轮次标识回答。生成和审核推理时只传入问答与历史。DPO 灌库阶段按需另取材料摘要。

独立 SFT 的导出和审计文件、CoT 的审阅稿和导出文件、DPO 目标库均不得与输入库、写入锁库或其 SQLite 附属文件（`-wal`、`-shm`、`-journal`）冲突。路径检查包括同一文件的硬链接。DPO 预览和正式灌库都检查目标库及其附属文件，发现冲突会在打开写库前停止。

## 来源共享与任务内留出

分库避免运行时相互依赖，但多个工作库可以由同一批可用讲座准备。仅凭数据库文件名无法证明训练材料与评测材料没有重叠。

不同数据集允许共享材料。若任务指定保留来源，交付前核对选中材料的 `video_key`、`cluster_id` 和衍生记录。按任务排除保留来源，例如 DPO 灌库可使用 `--exclude-videos-file`。CPT 的[簇划分](../../src/cpt/holdout.ts)只解决对应导出范围内的划分。综合文本须同时检查参与综合的各个来源。

需要备份或恢复时参照[验证与恢复](../verification.md)。
