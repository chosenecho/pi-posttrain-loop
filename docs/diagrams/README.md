# 项目架构图与关键时序图

这里长期维护 `pi-posttrain-loop` 的组件总览和四条核心时序。先看[架构总览](project-architecture.html)，再进入对应流水线；代码职责与运行契约见[模块架构文档](../architecture.md)。

本轮核对基线为源码提交 [`4c92ca03c4570b98b33b341c1a433b7ac1d47c08`](https://github.com/chosenecho/pi-posttrain-loop/tree/4c92ca03c4570b98b33b341c1a433b7ac1d47c08)，核对日期为 2026-11-30。图内源码链接固定到该提交，后续修改须重新核实受影响链路。

## 阅读入口

| 图 | 交互版 | 文档图片 | 可编辑源稿 |
| --- | --- | --- | --- |
| 核心组件、数据边界与外部模型 | [HTML](project-architecture.html) | [SVG](project-architecture.svg) | [JSON](project.architecture.json) |
| synth：出题、质检返工与追问 | [HTML](synth-sequence.html) | [SVG](synth-sequence.svg) | [JSON](synth.sequence.json) |
| cot：脱稿补写、规则检查与盲审 | [HTML](cot-sequence.html) | [SVG](cot-sequence.svg) | [JSON](cot.sequence.json) |
| eval make：造题、恢复、标定与冻结 | [HTML](eval-build-sequence.html) | [SVG](eval-build-sequence.svg) | [JSON](eval-build.sequence.json) |
| eval evaluate：候选盲测、批卷与报告 | [HTML](eval-run-sequence.html) | [SVG](eval-run-sequence.svg) | [JSON](eval-run.sequence.json) |

![核心组件与数据边界](project-architecture.svg)

HTML 可直接用浏览器打开，支持明暗主题、缩放、节点源码引用及关联时序图。代码托管平台通常只显示 HTML 源码；在仓库页面阅读时使用 SVG。HTML 与其同目录的 delivery receipt 一起保留。仓库属性固定本目录为 LF 换行，以保留源稿和产物的字节摘要；HTML / SVG 标为生成文件，其模板空白由 Archify 管理。

## 图中必须保持的边界

- synth 与 reasoning 共用主库，争用同一个物理数据库的写所有权；评测库拥有独立写会话。模型与工具执行期间不持有写事务。
- eval 从主库取得短只读快照；也可从文稿目录读取内容，但仍核对主库中持久化的 test 分区。冻结前再次核对材料 SHA、分区与训练题相似度。
- 生成、核验、补写、标定和批卷角色通过共享 Pi 运行时调用；每次角色调用创建新 Agent。候选模型走独立 HTTP 客户端。
- CoT writer / judge 不接收 material / transcript；候选模型不接收原文或当前轮参考答案。两者仍可接收各自允许的历史与上下文，不能据此推断答案或工具输出中没有来源信息。
- `completed` 表示工作池结束；CoT trace、评测 prediction 仍可能包含局部错误。训练导出只选通过记录，审阅稿可包含失败记录。
- Schema v5 的标定 / 批卷固定 batch spec 与输入，保存逐项回执；只有完整批次才切换发布指针，失败保留旧完整结果。成对报告按共同完整题集计算差值。
- 正式训练导出先检查输出路径、train / rubric-ready 来源与评测隔离，再暂存数据并最后发布 manifest。多个 rename 不组成事务；消费者须核验全部成员摘要。独立审阅稿不自动加入训练发布集合。

总览展示组件调用与 I/O，不表示机器部署。时序图按一题或一轮展开，条件箭头只在标签中的条件成立时执行；重复阶段压缩展示，实际预算和持久状态以源码为准。

## 重建图表

需要 Node.js `>=22.19.0` 和已安装的 Archify。首次生成使用 Archify `3.3.0`，未把 Skill 副本或用户机器路径写入项目依赖。[重建脚本](../../scripts/render-architecture.mjs)通过参数或 `ARCHIFY_CLI` 定位本机安装。

```powershell
# 换成当前机器已安装的 Archify CLI 绝对路径。
$env:ARCHIFY_CLI = "C:\path\to\archify\bin\archify.mjs"

# 依次重建全部图：JSON → HTML / delivery receipt → 浅色 SVG。
npm run docs:diagrams

# 只重建受影响的一张图。
npm run docs:diagrams -- --only synth

# 附加明暗主题、多视口截图，用于人工视觉复核。
npm run docs:diagrams -- --visual
```

也可直接传入路径，适用于不设置环境变量的场合：

```sh
npm run docs:diagrams -- --archify /absolute/path/to/archify/bin/archify.mjs
```

`--only` 支持 `architecture`、`synth`、`cot`、`eval-build`、`eval-run`。已有完整产物后可局部重建；首次生成应执行全部图，以使总览与子图链接都存在。

每张图执行完整 `finalize`：验证 JSON 和固定提交的源码范围、交付 HTML、严格检查、浏览器检查。四项全部通过后才将 SVG 导出到本次证据目录，导出成功再替换文档图片，支持重复重建。所有图串行构建，因为同目录交付共用锁；请勿对这个输出目录同时启动两次重建。

每次执行在已忽略的 `.archify/docs-diagrams/<时间戳>-<PID>/` 下保存新验收证据，不覆盖旧截图。`--visual` 生成截图，不代替人工审图。脚本不调用业务模型、不改源码引用和版本 pin，也不提交 Git。

## 随代码更新

1. 先读发生变化的入口、调用者、状态写入点和错误分支；在相关 JSON 中更新参与者、箭头、条件与说明。源稿是维护入口，HTML / SVG 是生成产物。
2. 更新相关 `sources` 的仓库相对路径和精确行号。涉及行为的引用应覆盖实际执行或写入位置，不能只引用上层调用或注释。
3. 在实现已进入本地提交、行号稳定后，将需要更新的图的 `meta.repository.revision` 改为已核实的完整提交 SHA；同步本页核对基线。不要仅为通过检查自动换 pin。不同图可以暂时对应不同提交，但应在本页注明各自基线。
4. 执行重建。新建或改名的图需同步脚本目标表、总览的 `href` / `drilldowns` 和子图的 `parentHref`；这些链接只引用同目录 HTML 文件名。
5. 查看桌面尺寸下的 SVG 和 HTML，沿主路径与每条条件分支走一遍，确认返回方、存储者、循环预算和跳过条件。重点检查文字裁切、交叉箭头归属及明暗主题可读性。
6. 在同一变更中提交受影响 JSON、HTML、SVG、delivery receipt 和文档入口；验收截图留在忽略目录。若改动只是样式且语义未变，保留原源码基线即可。

| 代码变更 | 至少复核的图 |
| --- | --- |
| CLI 分派、模块依赖、存储位置或外部适配器 | 总览及对应时序 |
| 出题工具、质检事务、返工预算、追问或 result 资格 | synth |
| CandidateTurn、脱稿输入、规则与盲审、trace 或导出 | cot |
| 造题计划、检查点、标定、分区与冻结资格 | eval make |
| Evaluation Spec、resume、history mode、候选请求、批卷与报告 | eval evaluate |

这些图记录已经核实的实现，不把未来方案画成现有能力。与实现不一致时，先核对代码与基线，再修改图；职责调整的设计理由仍写入 ADR。

## 时序图预览

### synth：出题与多轮质检

![synth 时序](synth-sequence.svg)

### cot：脱稿补写与导出

![cot 时序](cot-sequence.svg)

### eval make：造题、标定与冻结

![eval make 时序](eval-build-sequence.svg)

### eval evaluate：盲测、批卷与报告

![eval evaluate 时序](eval-run-sequence.svg)
