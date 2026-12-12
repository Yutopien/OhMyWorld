# AGENTS.md · 编码规范与架构红线

本仓库实现「多智能体独立交互系统」DSH 插件，所有代码生成与修改必须严格遵守 `技术共识文档.md`（v0.49）及 `docs/架构设计总览.md`，违反以下红线的代码一律视为缺陷[cite: 1]。

## 一、 架构与模块红线

1. **禁止创建独立 `PipelineEngine`**：顺序流水线直接作为 `TopologyEngine` 的一种模式策略实现；`pipeline_steps` 与 `tasks` 共用完全一致的 12 个状态枚举与检查点模型，不得编写两套状态流转逻辑[cite: 1]。
2. **禁止在 `TaskManager` / `ApprovalManager` 使用 `Command` 模式做撤销回滚**：系统不支持运行中状态回滚，所有业务修正均走 `attempt + 1` 前向返工并写入 `audit` 表[cite: 1]。
3. **恢复时禁止读取模板库**：`TopologyEngine` 与 `RecoveryCoordinator` 重建运行上下文时，只允许读取 `runs` / `tasks` / `pipeline_steps`、`rooms.configSnapshot` 及房间内 `pipelines` 定义，严禁回读模板库（R-05 / D19）[cite: 1]。
4. **禁止新建全局 transcript**：房间事件流通过只读 `RoomEventLogView` 从 DSH Session 日志、`mailbox` 与运行账本动态聚合，不得复制对话历史（D9 / D34）[cite: 1]。

## 二、 DSH SDK 集成红线

1. **成员创建路径**：所有房间成员统一通过 `ctx.agents.create({ sessionId, agentOptions, setup })` 创建，层级关系由插件 `agents.parentAgentId` 维护；严禁使用 DSH native subagent activation 树，也不依赖 `subagent.maxDepth`（D1 / Q7-1）[cite: 1]。
2. **冷恢复单飞锁**：投递前必须先调 `ctx.agents.get()`；仅当未命中且持久 Session 存在时，以 `agentId` 为键加 Singleflight 锁调用 `ctx.agents.resume()`，并重新执行 `setup()` 挂载 Prompt 与工具限制；严禁对存活 Agent 重复 `resume`（C19）[cite: 1]。
3. **System Prompt 分段注入**：在 `setup()` 中使用 `agentCtx.systemPrompt.section`（L0 `order: -900`、L1 `order: 10`、L2 `order: 20`）和 `context`（L3 `order: 100`）注册；**严禁使用 `complete: true`**；启动时必须调用 `ctx.systemPrompt.assemble()` 校验 L0/L1 存在且顺序正确（A21）[cite: 1]。
4. **持久化插件挂载**：bundle 必须同时挂载 `dsh-session-checkpoint-policy` 与 `dsh-session-persistence-jsonl`；插件存储 domain 名称必须符合 `/^[a-z][a-z0-9_]*$/`（`multiagent_room`）；`dsh-storage-domain` 的 `put/update` 写路径不自动校验，必须在 `RunLedger` 写前执行 Schema 校验（§13.1, §13.4）[cite: 1]。
5. **预算计量口径**：必须读取 `dsh-token-meter` 的 `tokenUsage` 四桶（`uncachedInputTokens + cacheReadTokens + cacheWriteTokens + outputTokens`）完整持久日志投影重算，**严禁使用 `ctx.tokenMeter.measure()`** 或逐条增量相加（C11 / §14.2）[cite: 1]。
6. **上下文压缩调用**：节点空闲时手动压缩只能调用 `compactNow(agent, signal)`，**严禁调用 `compactRegion`**（D20）[cite: 1]。
7. **工具隔离与禁用**：房间 Agent 白名单严禁暴露原生 `send_message`、`subagent`、`wait_agent`、`interrupt_agent`，ToolGuard 必须兜底拒绝并返回 `room/native-message-forbidden`；`ask_user_question` 仅允许 runtime root 使用（§15.13）[cite: 1]。

## 三、 核心语义收口约束（R-01 至 R-09）

- **R-01 人工标记完成**：仅限 `needs_review` 状态的任务/工序；通过统一完成写入服务更新 `status=completed`、`completionSource=manual`、`completionNote` 并补写检查点，**严禁伪造 `node_result`、严禁触发 `node_exit` 审批、严禁调用 `exec.concludeTurn()`**[cite: 1]。
- **R-02 / C9 权限隔离**：AI 模型工具（`room_message.task_assign`、`task_create`、`plan_submit`）的 `assigneeId` 必须是调用者直接创建的子代理（`parentAgentId`）；用户 UI 操作不受此限，可指派任意常驻成员[cite: 1]。
- **R-03 归档与失联判定**：目标为 `archived`、已移出常驻名单（`inRoster=false` 的常驻成员）或已释放的临时 Agent 时直接返回 `room/unknown-target` 且不调用 `resume()`；活跃临时 Agent（`lifecycle=temporary`、`status=active`，且 `currentTaskId` 绑定非终态任务）按 C18 允许其创建者与它互发指定消息，不因 `inRoster=false` 被拒。调度派发前发现 assignee 不可用时，将任务/工序标为 `needs_review`（`assignee_unavailable`），严禁自动改派或静默跳过[cite: 1]。
- **R-04 预算警报循环**：`alert` 分支超限进入 `budgetAlertState=pending_ack`，在用户确认前按配置周期（默认 10 分钟）反复提醒，确认后置 `acknowledged` 停止提醒[cite: 1]。
- **R-06 汇报投影**：`task_report` 写入 `mailbox` 时必须在同一逻辑事务写 `reports` 投影（`reportId = messageId`），正文与 `reworkRequest` 权威数据仅保存在 `mailbox` 中[cite: 1]。
- **R-07 审批驳回不可逆**：`rejected` 为已决策终态，永久保留，严禁改为 `superseded`；返工后重提节点审批必须生成新 `approvalId`[cite: 1]。
- **R-08 UI 状态映射**：`agents.status`（`creating/active/archived/orphaned`）与展示字段 `activity`（`idle/running/waiting_input`）严格分离；`released` 是动作，永不作为状态暴露[cite: 1]。
- **R-09 计划版本生成**：`plan_submit` 拒绝客户端传入 `planVersion`，由服务端在事务内按 `runs.planVersion + 1` 生成；`runs.pendingPlanId` 非空时，同 `planDigest` 幂等回放，不同则返回 `plan/version-conflict`[cite: 1]。
