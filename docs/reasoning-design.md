# CoT 训练导出的筛选与完整性

`npm run dm -- cot export` 将正式问答结果和已通过质检的思考骨架（CoT）组合成训练 JSONL。本页说明长度档位、对话完整性及导出计数；脱稿补写的依据见 [ADR 0003](adr/0003-blind-cot-backfill-without-source-material.md)。

## 正式训练资格与来源检查

普通 SFT 和 CoT 共用正式训练资格检查。默认来源必须是已完成的正式问答运行，具备 `training_enabled`、train 运行策略、非导入来源及允许的生产模式；旧记录未保存 mode 时兼容，显式 demo 或未知模式不获得正式身份。实际生产 mode 包含 sqlite-batch / sqlite-judge 及其 no-skill 变体，Skill 就绪资格仍由独立的 `training_enabled` 决定。

显式 `--runs` 不绕过检查。选中数据须具备持久 train 分区，缺分区时报 `training_split_unassigned`，由写流程确认分区后再导出；只读导出不补写分区。judge 执行时为本次尚未分区的目标持久分配明确分区，既有分区保持不变。指定 test/dpo 只得到 `review_dataset` / `dpo_candidate_pool`，不标记正式 SFT。

默认同目录评测库确实不存在时，manifest 记录 `evalGuard: not_configured`。显式 `--eval-db` 不存在、库损坏、schema 未知或不可读都报错；存在库时读取 source/suite 视频交集，命中则在写文件前报错。检查记录主库与评测库身份、来源身份摘要、选中样本内容摘要、策略版本和时间。两库采用独立只读快照，不承诺跨库原子性。

导出默认生成 `<out>.manifest.json`，全部数据文件先暂存并校验，再最后发布 manifest。中断后的检查方式见[文件发布手册](training-output-publication.md)。

## 选择导出模式

默认按轮展开（`expandTurns: true`）。`--tier` 筛选当前训练目标轮，样本保留它之前的全部 user / assistant 问答正文。历史 assistant 只含回答正文，当前目标轮附带 CoT。历史工具调用不随历史正文展开；目标轮自己的成功工具调用仍按既有工具格式导出。

指定 `--no-expand-turns`（`expandTurns: false`）后，每段对话导出一条样本。`--tier` 按末轮答案的长度档位决定整段是否入选，入选后保留全部轮次，每轮 assistant 都附带自己的 CoT。完整模式先取得整段候选对话，再做档位筛选。

长度档位使用现有 `inferThinkTier` 定义，按答案去除空白后的字符数计算：short 为 430 字及以下，medium 为 431–850 字，long 为 851 字及以上。筛选依据是答案长度，思考骨架长度和 trace 中保存的档位元数据均不改变这一规则。

例如，两轮对话的首轮为 short、末轮为 medium：

- 默认展开模式选 short，得到首轮样本；选 medium，得到带首轮纯正文历史的第二轮样本。
- 完整模式选 medium，得到包含两轮及各轮 CoT 的一条样本；选 short，跳过整段。

```bash
# 按末轮 medium 选整段，导出所有轮次
npm run dm -- cot export --no-expand-turns --tier medium --out output/cot-medium-dialogues.jsonl --manifest output/cot-medium-manifest.json

# 按目标轮 medium 筛选，历史回答保持纯正文
npm run dm -- cot export --tier medium --out output/cot-medium-turns.jsonl
```

## 完整对话的条件

同题选版、run、profile 和数据集分区筛选先确定对话来源。`--dedup latest` 使用最新来源，`earliest` 使用最早来源，`error` 在存在多个版本时报错。导出不会从另一来源 run 取轮次或 CoT 来补齐所选对话。

完整模式要求轮次编号恰为 `1..turnCount`，各轮声明的总轮数一致，并且每轮都有状态为 completed、裁决为 pass、正文非空的 CoT。首轮、中间轮、末轮或任意轮 CoT 缺失时，整段跳过。即使候选行数等于总轮数，编号为 `1,3,4` 的三行也不构成三轮完整对话。

指定 `--reasoning-run ID` 时，每轮 CoT 都须来自该 reasoning run。省略时，沿用每个 attempt 最新的合格 CoT；这些 CoT 可以来自不同补写运行，但仍必须对应所选问答来源的各个 attempt。

完整性检查先于末轮档位筛选。有缺口的对话计入完整性跳过；通过完整性检查后，才可能计入档位跳过。

两种模式均支持 `--format inline` 和 `--format reasoning_content`。前者为默认值，将思考块写入 assistant 的 content；后者将思考正文写入独立的 reasoning_content 字段。完整模式会保留各轮成功工具调用；`--system` / `--system-file` 指定的系统提示词放在样本开头。

## 查看跳过统计

CLI 返回的导出摘要以及 `--manifest` 写出的 JSON 包含以下字段：

- `skippedTierDialogues`：完整模式中，末轮答案档位不匹配的对话段数。
- `skippedIncompleteDialogues`：完整模式中，轮次不连续、轮数不一致或缺合格 CoT 的对话段数。
- `skippedDialogues`：完整模式跳过的总段数，等于上述两个对话计数之和。
- `skippedMissingTurns`：实际缺少的轮次或合格 CoT 数量。完整模式分别统计缺轮及已有轮次缺 CoT；档位不匹配不增加此数。展开模式沿用目标轮缺合格 CoT 的计数。

展开模式的三个对话段数计数均为 0。某段完整模式对话若只因编号异常被跳过，且没有缺少预期轮次或 CoT，`skippedMissingTurns` 可以为 0；诊断时应同时查看 `skippedIncompleteDialogues`。

不指定 `--tier` 时，合法对话保持样本顺序及随机种子行为。新增统计本身不消耗随机数。工具前思考的训练投影使用下述独立策略，可能使旧版和新版样本内容不同。

## 工具前思考的来源与训练投影

正式 CoT 导出固定采用 `thoughtPolicy: omit`，省略有稿作答时生成的原生 `preCallThought`。工具名、参数、真实返回结果及目标回答的盲补写思考继续保留，原始思考仍留在数据库和审阅记录。省略策略同时覆盖展开/整段与 inline/reasoning_content 模式。

manifest 包含：

- `toolThoughtPolicy: "omit"`。
- `omittedNativeToolThoughts`：实际导出步骤中非空原生思考的省略数量。
- `replacementToolThoughts: 0`：当前未补写工具前思考。
- `trainingProjectionVersion: "cot-tools-omit-native-v1"`。

格式器的 `reviewed-only` 模式只接受显式替代映射；值缺失、空白或 null 都省略，不回退到原生字段。正式 CoT 导出不开放 native 切换。成功步骤是训练投影，省略了失败和部分并发执行信息，不能用于完整会话回放。

## 补写后附带导出

`cot backfill --tier` 始终按目标轮选择本次补写范围。附带 `--export` 时，导出遵循本页的两种模式：例如只补写 medium 轮后使用 `--no-expand-turns`，所选对话的其他轮也须已有合格 CoT，才会导出完整样本。

需要完整对话时，可先覆盖全部档位补写，再按末轮档位单独导出：

```bash
npm run dm -- cot backfill --preset full
npm run dm -- cot export --no-expand-turns --tier medium --out output/cot-medium-dialogues.jsonl --manifest output/cot-medium-manifest.json
```

补写使用默认配置的模型服务；单独导出已有 CoT 不调用模型。使用 `--preset full` 会补写所选正式数据中的待补轮次，实际覆盖范围仍受 run、profile 和分区等参数约束。
