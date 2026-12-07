# 多智能体独立交互插件 · 工程架构设计（对齐技术共识 v0.49）

## 1. 架构总览

本插件以 DSH 客户端 bundle 形式交付，注册独立模式并声明 `multiagent_room` storage domain。整体遵循**事件驱动 + 状态机守卫 + 无状态策略调度**分层架构，对话历史完全托管给 DSH 原生 `dsh-session-persistence-jsonl`，插件仅持久化编排元数据与投递账本[cite: 1]。

### 目录结构规划

```text
src/
├── types/              # 14 张 domain 表的 TypeScript 定义与 Schema 校验器（§13.2）
├── state-machines/     # 纯函数状态迁移表与守卫（任务12态、消息9态、审批5态、预算状态）
├── storage/            # RunLedger（dsh-storage-domain 封装、乐观锁、双写投影）
├── runtime/            # AgentRuntime（Singleflight 实例注册表、Prompt 分层组装、临时 Agent 回收）
├── bus/                # RoomMessageBus（TurnBarrierOutbox、sequenceNo 串行投递队列）
├── events/             # EventHandlers（DSH 原生事件监听与状态翻译）
├── domain/             # TaskManager、ApprovalManager、ArtifactValidator、BudgetMonitor
├── topology/           # TopologyEngine 及三种 v1 模式策略（Roundtable / Supervisor / Pipeline）
├── recovery/           # RecoveryCoordinator（启动对账、needs_review 降级标注）
└── tools/              # room_message、node_result、task_*、plan_submit、room_member_* 工具注册
```

## 2. 十大核心模块与设计模式

| 模块 | 设计模式 | 核心职责与文档映射 |
| --- | --- | --- |
| **RunLedger** | `Repository` | 封装 `dsh-storage-domain` KV 表（`rooms`、`agents`、`plans`、`tasks`、`pipelines`、`pipeline_runs`、`pipeline_steps`、`checkpoints`、`runs`、`approvals`、`audit`、`mailbox`、`reports`、`interrupts`）；实现写前 Schema 校验、乐观锁（`taskVersion` / `planVersion`）及 `mailbox` + `reports` 同事务投影（§13.2, §17.10） |
| **AgentRuntime** | `Facade / Adapter + Factory` | 封装 `ctx.agents.create/get/resume`；提供按 `agentId` 加锁的 **Singleflight 实例注册表**防并发重复 resume；在 `setup()` 按固定 `order` 挂载 L0–L3 `systemPrompt` 并调 `assemble()` 自检；按 D30 判断临时 Agent 终局释放时机（§5.2, §6.5, §13.3, §17.5） |
| **EventHandlers** | `Observer` | 订阅 DSH 原生事件（`turn/end`、`agent/inbox/inserted`、`agent/inbox/claimed`、`agent/inbox/discarded`、`llm/retry-started`），翻译为内部投递回执、轮次结算与预算重算信号（§14.2, §15.8, §15.13） |
| **RoomMessageBus** | `Mediator + State Machine` | 中央消息中介；管理消息 9 态流转；内置 `TurnBarrierOutbox`（拦截 `deliveryMode=barrier` 消息至发送者 `turn/end` 后放行）与按 `senderSessionId + targetId` 隔离的 `sequenceNo` 串行投递队列（§15.2, §15.9, §15.12, §15.13） |
| **TaskManager** | `Domain Service + State Machine` | 管理任务与工序共用的 12 态流转；实现 `node_result` 五元组幂等回放（`taskId + taskVersion + attempt + status + resultDigest`）；执行返工后的 `inputDigest` / `outputDigest` 级联 `invalidated` 校验；隔离 Agent 侧 `node_result` 与用户侧 `manual` 人工完成路径（§9.7, §15.8, §15.11, §17.10） |
| **ApprovalManager** | `State Machine + Strategy` | 管理审批 5 态生命周期（保护 `rejected` 终态不被改为 `superseded`）；通过策略分发 `plan_approval`（按 `(planId, planLocalId)` 幂等物化任务树）与 `node_exit`（放行下游或触发返工）的副作用（§8.5, §8.6, §17.2, §17.10） |
| **ArtifactValidator** | `Strategy / Validator` | 校验产物路径是否在房间工作区内；流水线模式下额外校验 `manifest.json` 存在性、JSON 合法性及模板声明的 `outputSchema`（§6.6, §9.5） |
| **TopologyEngine** | `Strategy` | 无状态调度器，重建时只读房间快照与账本；内置自由圆桌（点名优先+轮转+举手+带外三栏共识快照）、主管-专员、顺序流水线（单链+`reworkTo`）三种 v1 策略；提供只读聚合视图 `RoomEventLogView`（§15.4, §15.5, §17.9） |
| **BudgetMonitor** | `Observer + State Machine` | 读取 `dsh-token-meter` 的 `tokenUsage` 四桶完整日志投影重算房间与 Agent 累计消耗；管理 100% 阈值 `terminate` 熔断或 `alert` 周期提醒状态机（`pending_ack` ↔ `acknowledged`）（§14, §17.10） |
| **RecoveryCoordinator** | `Coordinator` | 启动恢复编排：按 `parentAgentId` 层级单飞恢复 Agent；将所有 `running` 状态统一降级为 `needs_review` 并标注日志证据原因；分层对账在途 `mailbox` 与未决审批（§13.3, §17.3, §17.6） |
