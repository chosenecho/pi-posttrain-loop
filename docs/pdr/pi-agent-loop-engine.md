# PDR: Pi Agent Loop Engine 解耦架构设计

- **文档类型**：Preliminary Design Review（初步技术与架构设计方案）
- **关联决策**：[ADR-0001: 抽离独立的 Pi Agent Loop Engine 执行基座](../adr/0001-pi-agent-loop-engine-decoupling.md)
- **状态**：Implemented（已完成 Phase 1–4 落地与 `npm run check` 全量验证）
- **日期**：2026-12-02
- **适用范围**：`src/engine/`（新建）及 `src/shared/`、`src/synth/`、`src/reasoning/`、`src/stem/`、`src/eval/` 的渐进解耦

---

## 1. 背景与现状问题诊断

`pi-posttrain-loop` 已演化出四个依赖多角色 LLM 协作的业务域：`synth`（对话合成）、`reasoning/cot`（脱稿思考链补写）、`eval`（隔离盲测出题与裁判）与 `stem`（主机验算教材合成）。虽然底层都调用 `@earendil-works/pi-agent-core` 与 `@earendil-works/pi-ai`，但当前实现存在四类结构性耦合：

| 耦合点 | 当前代码位置 | 具体问题 |
| :--- | :--- | :--- |
| **1. 角色枚举反向污染执行核** | `src/shared/types.ts`、`src/shared/pi-runner.ts`、`src/stem/runner.ts`、`src/reasoning/engine.ts` | `RoleRequest.role` 写死了 `DialogueRole \| EvalRole`；`ROLE_THINKING_ENV` 仅认识 4 个 `synth` 角色。导致 `stem` 被迫将 `scenario/plan/solve` 映射伪装为 `question/answer`，`reasoning` 被迫将 `writer` 伪装为 `answer` 才能传 `thinkingLevel`。 |
| **2. 角色装配与输出校验散落重复** | `src/synth/prompts.ts`、`src/synth/skills.ts`、`src/eval/eval-prompts.ts`、`src/reasoning/engine.ts`、`src/stem/dialogue.ts` | 每个域各自读取 Prompt、各自按 XML 标签拼接 Skill、各自做 `isEvalSkillPath` 隔离、各自手写 JSON 解析与校验，缺乏统一的编译期快照与契约抽象。 |
| **3. 单步/工具 Runner 割裂与字段偷渡** | `src/shared/pi-runner.ts`、`src/synth/tool-runner.ts` | `createPiRunner` 与 `createPiSearchRunner` 重复初始化 provider/model/pacer；后者硬编码了 `web_search` 参数，而 `tool-runner.ts` 被迫把 `_questionMode`、`_taskSpec` 塞进 `request.input` 再靠 `transformInput` 剥除。 |
| **4. 程序化循环与 SQLite 强绑** | `src/synth/dialogue-loop.ts`、`src/eval/probe-loop.ts`、`src/reasoning/engine.ts`、`src/stem/dialogue.ts` | 并发池、冷启动预热（`warmupGate`）、失败重试（`runWithRetry`）、断点重放、调用审计在 4 个域各自重复编写，且直接调用具体 `Store` 方法，难以复用或做纯内存单测。 |

---

## 2. 目标、非目标与领域不变量

### 2.1 设计目标（Goals）

1. **执行核领域无关**：`PiRuntime` 只负责“按给定 `ExecutionProfile` 和工具列表跑完一次 Pi Agent 调用并返回结构化结果”，零业务角色名、零特定工具硬编码。
2. **角色定义完全独立**：每个角色是独立、自包含的 `RoleSpec`，统一表达 `System Prompt + 可选 Skill 槽位 + 上下文输入白名单 + 输出样式契约 + 可选工具工厂`，在启动期一次性编译并输出可审计快照（含 SHA-256）。
3. **程序化循环掌控多角色通讯**：角色之间零直接调用、零共享 Pi Agent 会话状态；由程序化 Loop 显式定义循环次数、动态思考强度/模型端点、通讯节奏、宿主验证插入点、重试与断点续跑。
4. **存储与审计解耦**：Engine 不导入 `node:sqlite`，通过极小 Adapter Seam 对接三库物理隔离；全套多角色 Loop 可仅凭内存 Fake Adapter 毫秒级测试。
5. **面向未来数据方法演进**：无缝支撑 [posttrain-data-improvements.md](../research/posttrain-data-improvements.md) 中规划的正向拒绝采样（Best-of-N STaR）、原生交错工具思考轨迹采集、难题降级/保留分支以及未来 DPO 采样，无需再改引擎内核。

### 2.2 非目标（Non-Goals）

- **不接管待测候选模型调用**：`src/eval/candidate-client.ts` 继续使用原生 `node:http` / `node:https` 直连候选模型，确保盲测结果不被 Agent 框架壳干扰。
- **不做重型 YAML/JSON 图编排 DSL**：业务流程保持 TypeScript 程序化编写，保留完整静态类型检查与宿主逻辑无缝插入能力。
- **不合并三座 SQLite 数据库**：`data-maker.sqlite`、`eval.sqlite`、`stem.sqlite` 继续保持物理分库及各自触发器/`application_id` 约束。
- **不改变 CLI 命令面与导出格式**：现有 `npm run dm -- <domain>` 参数与 JSONL/Manifest 协议保持向后兼容。

### 2.3 必须守住的核心不变量（Domain Invariants）

1. **`train` / `dpo` / `test` 严格隔离**：数据分区与导出前跨库查重（`eval-guard.ts`）仍由业务存储与导出层强制把守；Skill 隔离进一步前移到 `RoleAssembler` 编译期拦截。
2. **CoT 源文盲视**：通过 `RoleSpec.buildInput` 的类型边界强制保证原始转写稿无法进入 `cot.writer` / `cot.judge` 的输入构造。
3. **STEM 宿主机验算**：`src/stem/ledger.ts` 保持所有算式、`@id` 依赖与 SI 单位换算在宿主执行，作为 Loop 中的同步 `HostVerifier` 节点运行。
4. **Windows SQLite 安全**：`await` 模型网络请求期间绝不持有任何数据库写事务；所有 `DatabaseSync` 句柄继续在最外层 `finally` 块中显式关闭。

---

## 3. 总体分层架构与三条接缝（Seams）

```text
+-------------------------------------------------------------------------+
| Layer 4: Domain Workflows & Storage (synth / reasoning / eval / stem)   |
|   - 独立 RoleSpec 定义文件（每个角色一份）                                |
|   - 业务 Protocol（调用引擎原语编排角色沟通与宿主校验）                    |
|   - SQLite Store Adapter（实现 CheckpointAdapter / LoopObserver）        |
+-----------------------------------^-------------------------------------+
                                    | Seam C: Protocol + Storage Adapters
+-----------------------------------v-------------------------------------+
| Layer 3: Programmatic Loop Engine (src/engine/loop/)                    |
|   - LoopPolicy: maxTurns / maxRevisions / maxTaskMs / resolveExecution  |
|   - LoopSession: invoke() / stepKey 断点重放 / warmup / retry / events  |
|   - Patterns: runReviseLoop / runMultiTurnLoop / runBestOfN (可扩展)    |
+-----------------------------------^-------------------------------------+
                                    | Seam B: CompiledRole<TCtx, TOut>
+-----------------------------------v-------------------------------------+
| Layer 2: Role Registry & Skill Assembler (src/engine/role/)             |
|   - RoleSpec<TContext, TOutput, TToolDeps> 契约                          |
|   - RoleAssembler: 读取 -> 隔离守卫 -> XML 装配 -> SHA-256 不可变快照    |
+-----------------------------------^-------------------------------------+
                                    | Seam A: ExecutionRequest -> Result
+-----------------------------------v-------------------------------------+
| Layer 1: Pi Execution Kernel (src/engine/runtime/)                      |
|   - 单一深度模块 PiRuntime（合并原 pi-runner + pi-search-runner）        |
|   - 隐藏：Agent 隔离实例 / Pacer 限速与429冷却 / 工具预算与审计 / 取消   |
+-------------------------------------------------------------------------+

  [引擎之外] src/eval/candidate-client.ts  --->  原生 HTTP 直连候选模型盲测
```

| 接缝（Seam） | 两侧模块 | 真实适配器（Adapters） | 深度带来的收益 |
| :--- | :--- | :--- | :--- |
| **Seam A** `PiRuntime` | Loop Engine ↔ Pi SDK / 网络 | 1) 真实 Pi Agent Adapter<br>2) 测试用 Deterministic Fake / Replay Adapter | 全项目只需维护一份模型流式封装、限速、取消与工具审计逻辑；单测零网络依赖。 |
| **Seam B** `CompiledRole` | Loop Engine ↔ 业务角色定义 | 4 个域共计 15+ 个独立 `RoleSpec` | 角色与循环彻底解耦；思考强度/端点由循环控制，提示词/Skill/输入白名单/输出校验由角色自治。 |
| **Seam C** `CheckpointAdapter` & `LoopObserver` | Loop Engine ↔ 持久化层 | 1) `DataMakerStore`<br>2) `EvalStore`<br>3) `StemStore`<br>4) 内存测试 Adapter | 消除 4 份重复的审计与断点代码；Engine 零 SQLite 依赖，天然满足 Windows 锁安全。 |

---

## 4. 分层详细设计

### 4.1 Layer 1：Pi Execution Kernel（`src/engine/runtime/`）

合并现存 `createPiRunner` 与 `createPiSearchRunner` 为唯一深度模块 `createPiRuntime()`：

```ts
export type ThinkingLevel = "off" | "low" | "medium" | "high" | "max";

export interface EndpointConfig {
  readonly baseUrl: string;
  readonly modelId: string;
  readonly apiKey: string;
  readonly contextWindow: number;
  readonly minIntervalMs?: number;
}

export interface ExecutionProfile {
  readonly endpoint: EndpointConfig;
  readonly thinkingLevel: ThinkingLevel;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  /** 仅当本次调用挂载了工具时生效；0 或未挂载工具时等价于纯文本单步调用。 */
  readonly maxToolRounds?: number;
  /** 单步工具调用后是否立即返回 tool receipt（如 synth 出题写库工具），默认 false（多步回到文本回答）。 */
  readonly stopAfterToolReceipt?: boolean;
}

export interface ExecutionRequest {
  readonly systemPrompt: string;
  readonly input: Record<string, unknown>;
  readonly profile: ExecutionProfile;
  readonly tools?: readonly AgentTool[];
  readonly signal?: AbortSignal;
  readonly onToolAttempt?: (attempt: Readonly<ToolAttempt>) => void;
}

export interface ExecutionResult {
  readonly text: string;
  /** 可选：上游模型返回的原生推理文本（供未来正向 STaR 与交错思考使用）。 */
  readonly reasoningText?: string;
  /** 成功投影的训练工具步骤（含 preCallThought）。 */
  readonly toolSteps: ToolStep[];
  /** 完整工具调用审计明细（含失败、超限、参数非法）。 */
  readonly toolAttempts: ToolAttempt[];
  readonly durationMs: number;
}

export interface PiRuntime {
  execute(request: ExecutionRequest): Promise<ExecutionResult>;
}
```

**内核内部隐藏的关键行为**：
1. **每次调用新建独立 `Agent` 实例**：强制保证跨角色、跨题目零上下文残留。
2. **上下文预算守卫**：统一前置检查 `systemPrompt + input + maxTokens <= contextWindow`（吸收现 `src/stem/runner.ts` 的保护逻辑，所有域共享）。
3. **按 `baseUrl` 共享的 Pacer + 429 Cooldown**：在排队获取令牌后再启动 `timeoutMs` 计时器，避免排队耗时被误判为上游超时；禁用 HTTP `redirect` 防凭证/输入泄露。
4. **工具取消契约与清理**：所有注入的 `AgentTool` 自动经 `withCancellation` 包装绑定至 attempt 级 `AbortSignal`；`finally` 必执行 `agent.abort()` + `await agent.waitForIdle()` + `timeout.dispose()`。
5. **错误标准化**：统一归口为 `PublicError`（`model_missing_message` / `model_incomplete` / `model_empty_output` / `model_tool_failed` / `model_request_failed`），不暴露敏感响应体。

---

### 4.2 Layer 2：独立角色定义与 Skill 装配层（`src/engine/role/`）

一个角色的完整契约被封装为独立的 `RoleSpec`：

```ts
export type SkillIsolationPolicy = "train-only" | "eval-only" | "any";

export interface SkillSlot {
  /** 逻辑槽位名，用于绑定与审计快照（如 "answer-style"、"reasoning-writer"）。 */
  readonly name: string;
  /** 拼入 systemPrompt 时使用的 XML 包裹标签（如 "answer-style" -> <answer-style>...</answer-style>）。 */
  readonly xmlTag: string;
  readonly required?: boolean;
  /** 编译期强制执行的路径与白名单隔离策略。 */
  readonly policy: SkillIsolationPolicy;
}

export type PromptSource =
  | { readonly kind: "file"; readonly path: string; readonly label: string }
  | { readonly kind: "inline"; readonly text: string; readonly label: string };

export interface ToolRuntimeHooks {
  readonly signal: AbortSignal;
  readonly recordStep: (step: Omit<ToolStep, "stepNo">) => void;
  readonly recordCallStep: (toolCallId: string, step: ToolStep) => void;
}

export interface RoleSpec<TContext, TOutput, TToolDeps = void> {
  /** 命名空间唯一标识，如 "synth.answer"、"cot.writer"、"stem.plan"、"eval.probe_critic"。 */
  readonly id: string;
  readonly prompt: PromptSource;
  readonly skillSlots?: readonly SkillSlot[];
  readonly defaultThinking?: ThinkingLevel;
  readonly defaultMaxToolRounds?: number;
  readonly stopAfterToolReceipt?: boolean;

  /** 上下文视野白名单：决定该角色能看到哪些字段，在编译类型层面阻断信息越权。 */
  readonly buildInput: (ctx: TContext) => Record<string, unknown>;

  /** 输出样式约束与强类型解析：校验失败抛错，由 Loop 统一封装为 model_output_invalid。 */
  readonly parseOutput: (raw: string, ctx: TContext) => TOutput;

  /** 可选工具工厂：按需接收显式业务依赖，彻底取代 _questionMode / _taskSpec 偷渡。 */
  readonly buildTools?: (
    ctx: TContext,
    deps: TToolDeps,
    hooks: ToolRuntimeHooks,
  ) => AgentTool[];
}
```

#### 编译期装配器 `RoleAssembler`

在批次/工作流启动前调用一次 `assembleRole(spec, bindings)`，产出不可变对象 `CompiledRole<TContext, TOutput, TToolDeps>`：

```ts
export interface RoleSkillBinding {
  readonly slot: string;
  readonly path: string;
}

export interface CompiledRole<TContext, TOutput, TToolDeps = void> {
  readonly spec: RoleSpec<TContext, TOutput, TToolDeps>;
  readonly systemPrompt: string;           // 最终装配完毕的完整系统提示词
  readonly promptSha256: string;
  readonly skillSnapshots: readonly SkillSnapshot[];
  readonly toolDeps: TToolDeps;
}
```

**装配闸门规则**：
1. **Prompt 加载与非空校验**：去除 UTF-8 BOM，校验非空并计算 `promptSha256`。
2. **Skill 隔离硬拦截**：
   - `policy === "train-only"`：禁止任何 `skills/eval/*` 路径（吸收原 `src/synth/skills.ts` 规则）。
   - `policy === "eval-only"`：禁止任何训练专属 Skill（`question-design` / `followup-strategy` / `quality-judge` / `reasoning-writer` / `reasoning-judge`），且除白名单 `answer-style` 外必须位于 `skills/eval/` 下（吸收原 `src/eval/eval-prompts.ts` 规则）。
3. **确定性拼接与快照**：按 `skillSlots` 声明顺序将每个 `skill.body` 用 `<xmlTag>\n...\n</xmlTag>` 附加到 `systemPrompt` 尾部，生成标准 `SkillSnapshot[]` 供各域写入 `runs.skills_json`。
4. **支持无 Skill / 消融模式**：当某槽位 `required: false` 且未提供 binding 时，静默跳过拼接，天然支持 `*-no-skill` 实验模式。

---

### 4.3 Layer 3：程序化循环与多角色通讯编排（`src/engine/loop/`）

#### 4.3.1 角色间通讯原则：无共享记忆 + 显式黑板（Typed Blackboard）

- **单向投影，禁止隐式串台**：角色 A 绝不直接调用角色 B，也不共享 Pi Agent 的 `messages` 数组。
- **黑板即唯一真相**：程序化 Loop 持有一个强类型状态对象 `TState`（包含对话历史 `messages`、当前轮次 `turnNo`、草稿 `draft`、宿主验算账本 `ledger`、上一次审校意见 `feedback` 等）。每次调用角色时，由该角色的 `buildInput(ctx)` 从黑板中**白名单投影**出它被允许看到的那一小块数据。

#### 4.3.2 循环预算与动态执行策略（`LoopPolicy`）

```ts
export interface ExecutionResolveContext {
  readonly roleId: string;
  readonly stage: string;
  readonly turnNo: number;
  readonly attemptNo: number;
}

export interface LoopPolicy {
  readonly maxTurns: number;
  readonly maxRevisions: number;
  readonly maxTaskMs?: number;
  readonly concurrency: number;
  readonly callRetry: {
    readonly maxAttempts: number;
    readonly delayMs: number;
  };
  readonly warmup?: {
    readonly enabled: boolean;
    readonly keyFn?: (ctx: ExecutionResolveContext) => string;
  };

  /**
   * 集中掌控每个角色在不同阶段、不同重试次数下的模型端点、思考强度与 token 预算。
   * 例：followup 用 low；judge 走独立裁判端点 + high；第 3 次重写时自动升级思考强度。
   */
  readonly resolveExecution: (ctx: ExecutionResolveContext) => ExecutionProfile;
}
```

#### 4.3.3 统一调用管线 `LoopSession.invoke()`

`LoopSession` 为单个任务（如一道起始问题、一本教材章节任务、一个评测槽位）提供统一的受控调用原语：

```ts
export interface InvokeMeta {
  readonly stage: string;
  readonly turnNo: number;
  readonly attemptNo: number;
  /** 可选附加维度（如 Best-of-N 的 sampleIndex 或 slotId），用于生成唯一确定性 stepKey。 */
  readonly discriminator?: string;
  readonly inputRefs?: Record<string, unknown>;
}

export interface InvokedStep<TOutput> {
  readonly stepKey: string;
  readonly replayed: boolean;
  readonly rawText: string;
  readonly reasoningText?: string;
  readonly parsed: TOutput;
  readonly toolSteps: ToolStep[];
  readonly toolAttempts: ToolAttempt[];
  readonly durationMs: number;
}

export interface LoopSession {
  readonly taskId: string;
  readonly signal: AbortSignal;

  invoke<TCtx, TOut, TDeps>(
    role: CompiledRole<TCtx, TOut, TDeps>,
    ctx: TCtx,
    meta: InvokeMeta,
  ): Promise<InvokedStep<TOut>>;
}
```

**`session.invoke()` 内部固定执行顺序**：
1. 构造确定性 `stepKey = `${taskId}|t=${turnNo}|a=${attemptNo}|s=${stage}|r=${role.spec.id}${disc}``；
2. 查 `checkpoint?.get(stepKey)`：若命中完整缓存输出，直接运行 `role.spec.parseOutput(cached.rawOutput, ctx)` 并返回 `replayed: true`（解析失败则上报 `model_output_invalid`）；
3. 触发 `observer?.onStepStart(...)`；
4. 经过 `warmupGate`（若启用）→ `runWithRetry(callRetry)`：
   - 计算 `profile = policy.resolveExecution(...)`（若未显式覆写 `thinkingLevel`，回退 `role.spec.defaultThinking`）；
   - 调用 `role.spec.buildInput(ctx)` 生成纯 wire payload；
   - 若存在 `role.spec.buildTools`，在本次 attempt 生命周期内装配工具；
   - 调用 `piRuntime.execute(...)`；
   - 执行 `role.spec.parseOutput(result.text, ctx)`（解析失败归类为 `model_output_invalid` 参与受控重试）；
5. 成功后写入 `checkpoint?.save(stepKey, ...)` 并触发 `observer?.onStepFinish(...)`；失败触发 `observer?.onStepError(...)`。

#### 4.3.4 内置通讯节奏原语（`src/engine/loop/patterns.ts`）

基于 `LoopSession` 提供三个小而深的通用节奏构建块，覆盖当前全部 4 个业务域及后续路线图：

1. **`runReviseLoop`（生成 → 宿主校验 → 裁判审校 → 反馈重写）**
   - 每轮 `attemptNo = 1 .. maxRevisions + 1`：
     1. 调用 `produce(attemptNo, prevState, feedback)`（通常是某个生成角色，或像 STEM 一样是 `plan → ledger → solve` 组合子步）；
     2. 可选执行同步 **`HostVerifier`**（如 CoT 的 `runRuleChecks`、STEM 的 `executeLedger` + 占位符/纯文本校验）：若宿主校验直接否决，无需浪费 LLM 裁判调用，直接生成结构化 `feedback` 路由回下一轮重写；
     3. 可选调用 `judge` 角色，按判定结果分流：
        - `"pass"` → 终止并返回通过结果；
        - `"drop"` → 立即终止并返回弃置原因（或交由业务层决定降级/留存）；
        - `"revise"` → 记录 `feedback`（及可选 `repairTarget` 如 `"calculation" | "prose"`）进入下一次 attempt；
     4. 超出 `maxRevisions` 返回 `"exhausted"`。
2. **`runMultiTurnLoop`（多轮推进 + 终止判定）**
   - `turnNo = 1 .. maxTurns`：
     1. 执行本轮生产闭环（通常内部嵌套 `runReviseLoop`）；若本轮未 `pass`，立即按域策略中止（严格 all-or-nothing 或记录部分完成）；
     2. 触发 `observer.onTurnCommit` 落盘本轮结果；
     3. 若 `turnNo < maxTurns`，调用 `nextTurnDecider`（如 `followup` 或 `adversary` 角色）：返回 `stop` 则自然结束，返回 `followup` 则将新用户提问推入黑板进入 `turnNo + 1`。
3. **`runBatchPool`（并发批处理调度器）**
   - 复用现有 `runConcurrentPool`，为每个任务创建独立 `taskAbort = createAttemptCancellation(signal, policy.maxTaskMs)` 与 `LoopSession`，隔离单任务异常，汇总批统计结果。

#### 4.3.5 存储与观测接缝（零 SQLite 依赖）

```ts
export interface CheckpointRecord {
  readonly roleId: string;
  readonly rawOutput: string;
  readonly reasoningText?: string;
  readonly meta?: Record<string, unknown>;
}

export interface CheckpointAdapter {
  get(stepKey: string): CheckpointRecord | undefined;
  save(stepKey: string, record: CheckpointRecord): void;
  recordInvalid?(stepKey: string, record: { roleId: string; rawOutput: string; reason: string }): void;
}

export interface LoopObserver {
  onStepStart?(event: {
    taskId: string;
    stepKey: string;
    roleId: string;
    stage: string;
    turnNo: number;
    attemptNo: number;
    inputRefs?: Record<string, unknown>;
  }): void;
  onToolAttempt?(event: {
    taskId: string;
    stepKey: string;
    attempt: Readonly<ToolAttempt>;
  }): void;
  onStepFinish?(event: {
    taskId: string;
    stepKey: string;
    roleId: string;
    replayed: boolean;
    rawText: string;
    toolSteps: readonly ToolStep[];
    durationMs: number;
  }): void;
  onStepError?(event: {
    taskId: string;
    stepKey: string;
    roleId: string;
    rawOutput?: string;
    error: PublicError;
  }): void;
  onTurnCommit?(event: {
    taskId: string;
    turnNo: number;
    payload: unknown;
  }): void;
}
```

---

## 5. 四大业务域映射方案

### 5.1 `synth`（主库多轮对话合成）
- **独立角色**：
  - `synth.question`（绑定 `question-design`，`policy: "train-only"`，`stopAfterToolReceipt: true`，工具工厂挂载 `save_questions`）
  - `synth.answer`（绑定 `answer-style`，`policy: "train-only"`；`buildTools` 根据 Profile 与 `QuestionTaskSpec` 显式挂载 `web_search` / `todo` / `question` / `questionnaire`，**彻底删除 `_questionMode` / `_taskSpec` / `transformInput`**）
  - `synth.judge`（绑定 `quality-judge`，`policy: "train-only"`；`buildInput` 可见 `expected_phases` / `missing_slots` / `hidden_user_persona`，而 `synth.answer` 的 `buildInput` 不可见）
  - `synth.followup`（绑定 `followup-strategy`，`policy: "train-only"`）
- **循环节奏**：`runBatchPool` → `runMultiTurnLoop` → `runReviseLoop(synth.answer → synth.judge)` → `synth.followup`。
- **Adapter**：`DataMakerStoreObserver` 将 `onStepStart/Finish/ToolAttempt` 同步写入 `model_calls`、`tool_attempts`、`attempts`、`results`。

### 5.2 `reasoning / cot`（脱稿思考链补写）
- **独立角色**：
  - `cot.writer`（绑定 `reasoning-writer`，`policy: "train-only"`；`TContext` 类型仅含 `{ question, answer, history, lengthTier, previousReasoning?, feedback? }`，**类型层面杜绝传入 `sourceText`**）
  - `cot.judge`（绑定 `reasoning-judge`，`policy: "train-only"`；同样源文盲视）
- **循环节奏**：`runBatchPool` → 单轮 `runReviseLoop`（`cot.writer` → **HostVerifier `runRuleChecks`** → 可选 `cot.judge`）。
- **执行策略**：`resolveExecution` 直接按 `roleId === "cot.writer" | "cot.judge"` 路由到 `REASONING_*` / `REASONING_JUDGE_*` 独立端点与思考强度，**不再伪装成 `answer/judge`**。

### 5.3 `stem`（主机验算教材合成）
- **独立角色**：`stem.scenario`、`stem.plan`、`stem.solve`、`stem.judge`、`stem.followup`（各自从 `src/stem/dialogue.ts` 的大对象拆出独立 `RoleSpec`，统一声明 `parseOutput`）。
- **循环节奏**：
  - 先跑 `stem.scenario`（返回 `skip` 则提前结束）；
  - 再跑 `runMultiTurnLoop`，每轮内部 `runReviseLoop` 的生产子步为：
    - 首次或 `repair === "calculation"`：`stem.plan` → **HostVerifier `executeLedger`**（失败直接带着 `LedgerValidationError` 路由回 `stem.plan`）→ `stem.solve` → 宿主 `{{result:id}}` 渲染与 `isStemPublicText` 检查；
    - `repair === "prose"`：跳过重算，直接调 `stem.solve` 做局部 patch 编辑；
    - 通过宿主校验后交 `stem.judge`，按 `decision` 与 `repair` 精确分流。
- **Adapter**：`StemCheckpointAdapter` 映射现有的 `StemDialogueCheckpoint` JSON 落盘到 `stem.sqlite`，**彻底删除 `src/stem/runner.ts` 中的 `piRoles` 映射表**。

### 5.4 `eval`（隔离盲测出题与评分）
- **独立角色**：`eval.probe_writer`、`eval.probe_critic`、`eval.reference`、`eval.verifier`、`eval.adversary`、`eval.bare_answer`、`eval.grader`（全部在 `SkillSlot` 上声明 `policy: "eval-only"`，编译期阻断任何训练 Skill 混入）。
- **循环节奏**：
  - 出题：`eval.probe_writer` → 槽位级 `runReviseLoop(eval.probe_critic)` → `runMultiTurnLoop(eval.reference → eval.verifier → eval.adversary)`；
  - 标定与评分：直接调用 `session.invoke(eval.bare_answer / eval.grader)`。
- **Adapter**：`EvalStoreCheckpointAdapter` 与 `EvalStoreObserver` 对接 `eval_agent_calls` 与 `probe_build_slots` 断点恢复。
- **引擎外保留**：`src/eval/candidate-client.ts` 不接入 `PiRuntime`。

---

## 6. 目标目录结构

```text
src/
  engine/
    index.ts                     # 统一公共导出面（最小接口暴露）
    runtime/
      types.ts                   # EndpointConfig, ExecutionProfile, ExecutionRequest/Result, PiRuntime
      pi-runtime.ts              # 合并原 pi-runner + pi-search-runner 的唯一执行核
      config.ts                  # 通用环境变量解析与多端点回退工具（消除各域重复解析）
    role/
      types.ts                   # RoleSpec, SkillSlot, CompiledRole, SkillIsolationPolicy
      assembler.ts               # RoleAssembler（加载、隔离守卫、XML 装配、SHA-256 快照）
    loop/
      types.ts                   # LoopPolicy, LoopSession, CheckpointAdapter, LoopObserver
      session.ts                 # LoopSession 实现（stepKey 断点重放 + warmup + retry + 审计）
      patterns.ts                # runBatchPool / runReviseLoop / runMultiTurnLoop
  shared/                        # 保留通用基础工具（paths, schema, pacer, cancellation, retry, public-error, skill-loader, web-search, pi-tools）
  synth/
    roles/                       # question.ts, answer.ts, judge.ts, followup.ts
    protocol.ts                  # 基于 LoopEngine 的 synth 多轮合成协议
    ...                          # profiles, store, split-hash, eval-guard, training-export-policy
  reasoning/
    roles/                       # writer.ts, judge.ts（源文盲视类型契约）
    protocol.ts                  # 基于 runReviseLoop + checks.ts 的 CoT 补写协议
    ...
  stem/
    roles/                       # scenario.ts, plan.ts, solve.ts, judge.ts, followup.ts
    protocol.ts                  # 基于 LoopEngine + ledger.ts HostVerifier 的 STEM 协议
    ...
  eval/
    roles/                       # probe-writer.ts, probe-critic.ts, reference.ts, verifier.ts, adversary.ts, grader.ts
    candidate-client.ts          # 明确独立于 Engine 之外的裸模型客户端
    ...
```

---

## 7. 分阶段迁移路线与测试策略

为控制变更风险，拆分为 4 个可独立合入的 Phase，**每个 Phase 结束均必须通过 `npm run check`（typecheck + 全量单测 + Python 脚本测试）**：

| 阶段 | 交付内容 | 验证与退出标准 |
| :--- | :--- | :--- |
| **Phase 1: 构建 `src/engine/` 骨架与 `PiRuntime`** | 新建 `src/engine/runtime/`、`src/engine/role/`、`src/engine/loop/` 及独立单测；将 `src/shared/pi-runner.ts` 改为 `createPiRuntime()` 的薄兼容层（现有调用方零改动）。 | 1) 新增 `test/engine/` 单元测试覆盖 Pacer、取消、工具审计、Skill 隔离拦截、`runReviseLoop`/`runMultiTurnLoop` 断点重放；<br>2) 全量 `npm run check` 零回归。 |
| **Phase 2: 试点迁移 `reasoning` 与 `stem`** | 为 `cot` 和 `stem` 建立独立 `roles/` 与 `protocol.ts`；接入 `LoopSession` 与 `CheckpointAdapter`；删除 `src/stem/runner.ts` 的 `piRoles` 伪装表与 `src/reasoning/engine.ts` 的角色名 hack。 | 1) `cot` 源文盲视测试、规则+裁判双审测试全绿；<br>2) `stem` 主机 ledger 验算、`repair: calculation/prose` 分流与断点重放测试全绿；<br>3) `npm run check` 通过。 |
| **Phase 3: 迁移 `synth` 工具装配与多轮循环** | 拆分 `synth/roles/*`；将 `src/synth/tool-runner.ts` 迁入 `synth.answer` 的 `buildTools`；移除 `_questionMode` / `_taskSpec` / `transformInput`；`dialogue-loop.ts` 接入 `runMultiTurnLoop` 与 `DataMakerStoreObserver`。 | 1) `standard` / `search` / `todo` / `clarify` 全 Profile 测试与工具审计测试全绿；<br>2) 导出防泄漏测试全绿；<br>3) `npm run check` 通过。 |
| **Phase 4: 迁移 `eval` 探针与评分流水线并清理兼容层** | 拆分 `eval/roles/*`（全量启用 `policy: "eval-only"`）；`probe-loop.ts` 接入 `EvalStoreCheckpointAdapter`；确认 `candidate-client.ts` 零依赖 `src/engine/`；移除过时的兼容胶水代码。 | 1) 评测出题断点续跑、不可变套卷冻结、Skill 隔离拦截测试全绿；<br>2) `npm run check` 通过。 |

### 测试策略（Replace, Don't Layer）
- 所有跨角色 Loop 测试均在 **Seam A（`PiRuntime`）** 和 **Seam C（`CheckpointAdapter` / `LoopObserver`）** 注入确定性内存 Fake，直接测试真实 `RoleAssembler` + 真实 `RoleSpec.buildInput/parseOutput` + 真实 `LoopSession` + 真实 `HostVerifier`，不 mock 内部私有函数。
- 针对 SQLite Adapter 的持久化测试继续沿用临时目录 + `finally { store.close(); }` 清理模式，确保 Windows 句柄安全。

---

## 8. 评审与待确认清单（Review Checklist）

在进入 Phase 1 编码前，建议快速确认以下 4 个设计细节：

1. **原生 `reasoningText` 透传**：是否从 Phase 1 起就在 `ExecutionResult` 中一并提取上游流式响应里的 `thinking` / `reasoning_content` 片段，为后续 [posttrain-data-improvements.md](../research/posttrain-data-improvements.md) 的正向 STaR 与交错思考留好口子？（**推荐：是**，改动极小且避免二次动内核。）
2. **动态思考强度配置粒度**：环境变量是否保留旧的 `LLM_QUESTION_THINKING_LEVEL` 等作为兼容回退，同时新增按 `roleId` 映射的通用覆写入口（如 `LoopPolicy.resolveExecution` + CLI/Preset 覆盖）？（**推荐：保留旧环境变量向后兼容，新增通用策略表。**）
3. **`stem` 提示词外部化**：Phase 2 拆分 `stem/roles/` 时，是否将目前内联在 `src/stem/dialogue.ts` 的 5 段系统提示词提取到 `prompts/stem/*.md` 文件，与 `synth` / `cot` / `eval` 保持一致？（**推荐：提取到 `prompts/stem/*.md`，便于版本 diff 与 Skill 扩展。**）
4. **工具预算配置归属**：`maxSearchCalls` / `maxTodoCalls` / `maxClarifyCalls` 继续由具体工具工厂（`buildTools`）持有预算计数器，而 `PiRuntime` 只控制全局总轮次上限 `maxToolRounds`——这种两级职责切分是否符合你的预期？
