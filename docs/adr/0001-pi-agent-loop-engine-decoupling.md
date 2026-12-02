---
status: accepted
date: 2026-12-02
---

# ADR-0001: 抽离独立的 Pi Agent Loop Engine 执行基座

## 背景与决策

当前 `pi-posttrain-loop` 的四个业务域（`synth`、`reasoning/cot`、`eval`、`stem`）都依赖 Pi Agent 驱动多角色模型调用，但执行逻辑与业务域深度耦合：`src/shared/types.ts` 和 `src/shared/pi-runner.ts` 硬编码了 `DialogueRole` / `EvalRole` 角色枚举与思考强度环境变量（迫使 `stem` 和 `reasoning` 伪装成 `synth` 角色名）；Prompt 与 Skill 拼装、路径隔离和输出解析在四个域各自重复实现；`createPiSearchRunner` 特判了 `web_search` 并通过 `_taskSpec` 下划线字段偷渡业务元数据；并发预热、失败重试、断点重放与审计落盘则在各业务循环中复制了四遍并直接绑死具体 SQLite Store。

我们决定引入完全领域无关的 **`Pi Agent Loop Engine`**（位于 `src/engine/`），按「**Pi Execution Kernel → Role Registry & Skill Assembler → Programmatic Loop Engine → Domain Workflows & Storage**」四层解耦，并通过三条显式接缝（`PiRuntime`、`CompiledRole`、`CheckpointAdapter / LoopObserver`）将执行基座与业务域、数据库物理隔离。同时**刻意将 `src/eval/candidate-client.ts` 保留在 Engine 之外**，确保盲测待测候选模型时直接走原生 HTTP，不受任何 Agent 循环壳干扰。

详细接口契约与迁移方案见独立设计文档：[docs/pdr/pi-agent-loop-engine.md](../pdr/pi-agent-loop-engine.md)。

## 备选方案对比

1. **维持现状，仅在 `src/shared/pi-runner.ts` 上增量修补**
   - *放弃原因*：每新增一个业务角色或新采样范式（如正向 Best-of-N、交错工具思考、DPO 裁判），都要修改共享角色联合类型、环境变量查表和各域重复的循环代码，且无法消除 `_taskSpec` 偷渡与 `stem/reasoning` 角色伪装。
2. **引入声明式 JSON/YAML Graph DSL 工作流引擎**
   - *放弃原因*：本项目的核心价值在于强类型不变量（如 CoT 源文盲视、STEM 宿主机 `ledger.ts` 算术与量纲验算、`repair: "calculation" | "prose"` 精准回退）。DSL 图配置会丢失 TypeScript 静态类型检查，反而增加序列化/调试复杂度，难以自然表达宿主验算插入点。
3. **采用 TypeScript 程序化 Loop Engine + 声明式独立 `RoleSpec`（已选定）**
   - *选择原因*：
     - **角色独立且自约束**：每个角色由独立的 `RoleSpec<TContext, TOutput>` 声明 System Prompt、可选 Skill 槽位（含 `train-only` / `eval-only` 编译期隔离守卫）、上下文视野白名单 `buildInput`、强类型输出契约 `parseOutput` 与可选工具工厂 `buildTools`。
     - **多角色通信由程序化 Loop 显式掌控**：角色之间永不共享 Pi Agent 历史，全部经由 Loop 维护的强类型黑板（Blackboard）通信；Loop 集中约束循环次数（`maxTurns` / `maxRevisions`）、动态思考强度与端点路由（按 `roleId / stage / attempt`）、超时预算、断点重放与节奏控制，同时允许在任意节点无缝插入宿主验证器（`ledger.ts` / `checks.ts`）。
     - **引擎零数据库依赖**：通过极小的 `CheckpointAdapter` 和 `LoopObserver` 接缝对接三库隔离，引擎核心可在无网络、无 SQLite 的内存中做毫秒级确定性测试。

## 影响与约束

- **四大核心不变量从“人工约定”升级为“结构化保障”**：
  1. **分区与 Skill 隔离**：`RoleAssembler` 在启动编译期强制拦截训练/评测 Skill 跨界加载；数据分区与 `eval-guard` 仍留在业务存储层。
  2. **CoT 源文盲视**：`cot.writer` / `cot.judge` 的 `RoleSpec.buildInput` 在类型层面就不接受原始文稿字段，从根源阻断泄漏。
  3. **STEM 主机验算**：`src/stem/ledger.ts` 作为程序化 Loop 中的同步 `HostVerifier` 节点挂载在 `plan` 与 `solve` 之间，零耦合于引擎本体。
  4. **Windows SQLite 安全**：Engine 运行期绝不持有数据库连接；所有持久化发生在 `CheckpointAdapter` / `LoopObserver` 同步回调中，数据库句柄继续由上层 `finally` 统一关闭。
- **兼容性与迁移成本**：需要经历四个渐进阶段（Kernel 合并 → `cot`/`stem` 试点 → `synth` 工具与多轮迁移 → `eval` 断点统一），期间通过薄兼容层保留现有对外行为与测试，不一次性大爆炸重写。
- **显式边界**：`eval` 盲测候选模型客户端（`src/eval/candidate-client.ts`）永远不得接入 `PiRuntime`，以防测试偏差。
