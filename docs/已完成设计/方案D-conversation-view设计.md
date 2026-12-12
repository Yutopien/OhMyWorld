# 方案 D：将多智能体房间接入 DSH 原生会话视图

- **已实现并通过自动化验收**　基线 `f730bd0` 已注册 `conversation.view`，DSH `0.2.2-rc.5` 发布验收通过。下文保留原方案和可选后续项，视觉与真实模型效果仍待人工验收。
- **适用环境**：DSH `0.2.2-rc.5`、插件 `@local/dsh-multiagent-room` `0.1.0`
- **目标读者**：插件前端/后端开发者、产品设计、验收人员
- **相关文档**：[技术共识文档.md](../../技术共识文档.md)、[08-客户端界面与模板库.md](../功能说明书/08-客户端界面与模板库.md)、[目录结构设计.md](../目录结构设计.md)

---

## 1. 摘要

本方案把“多智能体房间”从一个**右侧栏房间面板**升级为 DSH 原生会话窗口中的一个正式视图标签页：

```text
原生 Session 对话窗口
├── Chat（默认，单 Agent 对话）
├── 多智能体房间（本方案新增的 Conversation View）
└── 轨迹 / 统计等其他视图
```

用户切换到“多智能体房间”后，**整个原生会话主区域**显示所有 Agent 的合并发言；底部仍使用房间自己的消息输入区。原生 `Chat` 标签仍保留，仍然是主持人/根 Agent 的单 Agent 对话。

本方案不合并 Session、不创建全局 transcript、不修改 DSH 核心代码，只使用当前 DSH 已提供的 `conversation.view` 客户端扩展点。

---

## 2. 目标与非目标

### 2.1 目标

1. 在 DSH 原生会话窗口的标签栏中增加一个“多智能体房间”视图；
2. 该视图显示所有成员的消息，带成员名称、角色、时间、广播标记和原生轨迹入口；
3. 复用现有 `RoomReadView` / `RoomEventLogView` / `RoomView` / `RoomTimeline` 的数据与组件；
4. 不改变房间根 Session、成员 Session、`mailbox`、运行账本和 Host API；
5. 用户仍可通过 `Chat` 标签查看主持人/根 Agent 的原生单 Agent 对话；
6. 为后续“纯程序主持人”或“无主控房间”保留 UI 扩展空间。

### 2.2 非目标

1. **不把多个 Agent 合并进一个 DSH Session**；
2. **不把其他 Agent 的消息注入默认 `Chat` 标签的消息列表**；
3. 不新建全局 transcript，不复制对话原文到插件账本；
4. 不改变 `RoomEventLogView` 的只读聚合语义；
5. 不在本方案中实现“纯程序主持人”或“无主控房间”；
6. 不改变主管-专员/流水线模式的原生 `Chat` 行为。

---

## 3. 当前问题

当前插件的房间界面注册在 `sidebar.right.pane.tab`，也就是 DSH 右侧栏的“多智能体房间”页签：

- 原生 `Chat` 仍只显示主持人/根 Agent 的对话；
- 其他 Agent 的消息在右侧 `RoomTimeline` 中聚合；
- 用户要在“看主持人聊天”和“看房间讨论”之间切换注意力；
- 房间讨论没有成为原生会话窗口的主视图。

用户希望的是：**在用户与 Agent 对话的原生会话窗口中，直接看到多个 Agent 的发言，而不是只能在右侧时间线里看。**

---

## 4. 可行性验证

### 4.1 当前 DSH 的官方扩展点

在当前安装的 DSH `0.2.2-rc.5` 中，`@deepseek-ai/dsh-client-ui-conversation` 提供了 `conversation.view` 客户端 Slot：

```ts
// @deepseek-ai/dsh-client-ui-conversation/src/client/contract/slots.ts
'conversation.view': {
  kind: 'list'
  scope: 'session'
  owner: ConvViewOwnerProps
}
```

其语义是：

> Registered Conversation target Views, rendered one at a time.
> （注册的 Conversation 目标视图，一次只渲染一个。）

`ConversationSessionHeader` 会从 `slots.entries('conversation.view')` 生成标签页列表；`DefaultConversationViews` 会把当前选中的视图渲染在原生会话主体区域。

当前 DSH 中已有多个包使用这个扩展点：

- `@deepseek-ai/dsh-client-ui-chat` 注册 `chat` 视图；
- `@deepseek-ai/dsh-client-ui-trajectory` 注册轨迹视图；
- `@deepseek-ai/dsh-experimental-client-ui-stats` 通过 `ctx.slots.inject('conversation.view', ...)` 注册统计视图，README 明确说明它只贡献一个 `conversation.view` 条目，没有配置字段。

### 4.2 结论

**方案 D 可行，且不需要修改 DSH 核心。**

它落地为：

- 在当前插件的 `ui/index.ts` 中注册一个 `conversation.view` 条目；
- 条目 id 例如 `multiagent-room`；
- 条目组件复用现有 `RoomView` / `RoomClient` / `useRoomView`；
- DSH 自动把它显示为原生会话窗口的一个标签页。

这不是“消息插入 Chat”，而是“新增一个原生 Conversation View 标签页”。

---

## 5. 方案总体设计

### 5.1 用户可见形态

```text
┌─────────────────────────────────────────────────────────────┐
│ 会话标题                                      [Chat] [多智能体房间] [轨迹] │
├─────────────────────────────────────────────────────────────┤
│ 多智能体房间                                                │
│                                                             │
│ 用户 · 广播    这个方案怎么做？                              │
│ 主持人 · moderator   请甲先发言。                            │
│ 甲 · 架构师    我建议先做数据层。                             │
│ 乙 · 评审      我担心性能。                                 │
│ 丙 · 开发      可以先做 POC。                               │
│                                                             │
│ ┌─────────────────────────────────────────────────────────┐ │
│ │ 在这个原生对话窗口里输入房间消息…                        │ │
│ └─────────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────────┘
```

- `Chat` 标签：主持人/根 Agent 的原生单 Agent 对话；
- `多智能体房间` 标签：所有成员发言的聚合视图；
- 两个标签共享一个原生会话窗口，但切换时主体内容不同；
- 房间数据仍来自 `RoomReadView` / `RoomEventLogView`。

### 5.2 与右侧栏时间线的区别

| 维度 | 右侧栏时间线 | `conversation.view` |
|---|---|---|
| 显示位置 | 原生会话右侧辅助面板 | 原生会话主区域标签页 |
| 原生 Chat | 保持可见 | 保留为另一个标签页 |
| 用户注意力 | 主聊天 + 侧栏同时看 | 在 Chat / 多智能体房间之间切换 |
| 时间线内容 | 消息 + 房间事件（任务、运行、检查点等） | 可复用同一聚合，也可做纯聊天过滤 |
| 适合场景 | 监控讨论、边聊边看 | 把多 Agent 讨论当作主聊天窗口 |
| 是否合并 Session | 否 | 否 |
| 是否改变投递/账本 | 否 | 否 |

> 如果 `RoomConversationView` 直接复用 `RoomView`，两边内容会几乎一致，区别主要是**容器、入口和主次关系**。如果要做成纯聊天视图，应在 `RoomConversationView` 中过滤 `RoomTimeline` 的事件类型，只保留用户/Agent 消息。

### 5.3 数据流

```text
RoomConversationView
        │
        │  useRoomView(client)
        ▼
RoomClient.query({ type: 'room' })
        │
        ▼
Host RoomEndpoints
        │
        ▼
RoomReadView
  ├─ timeline: RoomTimelineEventView[]
  ├─ members / nodes / configSnapshot
  └─ runs / tasks / approvals / recovery 等
        │
        ▼
RoomView / RoomTimeline / MemberFilter
```

- 数据来源不变：`RoomEventLogView` 从 DSH Session 日志、`mailbox`、`runs/tasks/pipeline_steps/checkpoints` 只读聚合；
- `RoomReadModels.projectTimeline()` 负责投影 `RoomReadView.timeline`；
- 不新增后端接口；
- 不新增数据库表；
- 不改变 `RoomReadView` / `RoomEventView` 数据结构。

---

## 6. 详细改动

### 6.1 `ui/index.ts`

#### 6.1.1 扩展本地 Slot 类型

当前 `SlotOptions` 只声明 `name/id/key/order/locale`，需补上 `label`：

```ts
type SlotOptions = {
  name: string
  id?: string
  key?: string
  order?: number
  locale: string
  label?: () => string
}
```

#### 6.1.2 注册 `conversation.view`

在 `apply(ctx)` 中增加：

```ts
const conversationViewId = 'multiagent-room'

ctx.effect(() => ctx.slots.inject('conversation.view', () =>
  ctx.slots.register({
    name: 'conversation.view',
    id: conversationViewId,
    order: 20,
    locale: namespace,
    label: () => t('多智能体房间'),
  }, RoomConversationSlot)
), 'multiagent-room: conversation view')
```

#### 6.1.3 `RoomConversationSlot` 组件

建议和现有 `RoomSidebar` 放在同一个 `apply` 作用域内，复用它的 `RoomClient`、`nativeModel`、`openTrajectory` 逻辑：

```tsx
function RoomConversationSlot({ sessionId, t }: SessionSlot) {
  const client = useMemo(() => new RoomClient(sessionId), [sessionId])
  const models = useMemo(
    () => ctx.modelDirectories?.directoryFor(sessionId).store ?? emptyNativeModels,
    [sessionId],
  )
  const { current } = useSyncExternalStore(
    models.subscribe,
    models.getSnapshot,
    models.getSnapshot,
  )
  return localized(t, createElement(RoomView, {
    client,
    openTrajectory: ref => ctx.uiWorkspace.openSession(ref.sessionId),
    nativeModel: current,
  }))
}
```

> `RoomView` 已经使用 `height:100%; overflow:auto`，可以直接放入原生 conversation 主体；如果原生会话的 padding 与侧栏不同，再通过外层 wrapper CSS 调整。

### 6.2 新增 `ui/room/RoomConversationView.tsx`（可选拆分）

如果不想把逻辑都塞进 `ui/index.ts`，可以单独拆出：

```tsx
export interface RoomConversationViewProps {
  sessionId: string
  t: (key: string) => string
}

export function RoomConversationView({ sessionId, t }: RoomConversationViewProps) {
  const client = useMemo(() => new RoomClient(sessionId), [sessionId])
  // RoomView 内部自行调用 useRoomView(client)，这里只负责传入 client 和上层能力。
  return <RoomText.Provider value={t}>
    <RoomView
      client={client}
      openTrajectory={/* 由上层注入，通常为 ctx.uiWorkspace.openSession */}
      nativeModel={/* 由上层从 ctx.modelDirectories 读取 */}
    />
  </RoomText.Provider>
}
```

MVP 推荐直接复用 `ui/index.ts` 里的 `RoomSidebar` 逻辑，避免重复维护 `RoomClient`/`nativeModel` 适配代码；等界面稳定后再抽取共享 `RoomSurface`。

### 6.3 `RoomView` / `RoomTimeline` 适配

#### MVP

- `RoomView` 无需改逻辑，直接复用；
- `RoomView` 内部的 `RoomTimeline`、`MemberFilter`、`RoomDrawer`、`AgentDetailDrawer` 都照常工作；
- `.rm-root` 已是 `height:100%; overflow:auto`，适合原生视图主体。

#### 后续优化

新增可选的 `RoomConversationView` 模式，和完整房间面板区分：

| 模式 | 显示内容 |
|---|---|
| `full`（复用 `RoomView`） | 时间线、成员筛选、房间设置、抽屉、详情 |
| `chat`（新视图） | 只显示用户/Agent 消息 + 输入框 |
| `monitor`（右栏） | 现有 `RoomTimeline` + 房间事件 |

如果要做 `chat` 模式，可给 `RoomTimeline` 增加 `messagesOnly?: boolean`，过滤：

- `event.sourceTable === 'session'` 的 `user/message` / `assistant/message`；
- `event.broadcast === true` 的广播用户消息；
- 排除 `runs / tasks / pipeline_steps / checkpoints` 事件，除非产品明确希望把它们混入聊天流。

### 6.4 `package.json` / DSH Client 注入

当前 `package.json` 已有：

```json
"client": {
  "platform": "web",
  "immediately": true,
  "inject": [
    "@deepseek-ai/dsh-client-locale",
    "@deepseek-ai/dsh-client-ui-conversation",
    "@deepseek-ai/dsh-client-ui-model-selection",
    "@deepseek-ai/dsh-client-ui-session",
    "@deepseek-ai/dsh-client-ui-sidebar-right",
    "@deepseek-ai/dsh-client-ui-workspace"
  ]
}
```

`@deepseek-ai/dsh-client-ui-conversation` 已包含，所以 `conversation.view` Slot 已声明，不需要新增依赖。

### 6.5 Tab 可见性策略

`conversation.view` 是全局 `list` Slot：`viewTabs()` 会枚举所有注册条目，并生成原生会话标签。当前 DSH 的 `viewTabs()` 没有按 Session preset 过滤。

因此有三种策略：

#### 策略 A：接受在全部会话显示“多智能体房间”标签

- 最简单；
- 非多智能体房间 Session 点击后，`RoomConversationSlot` 返回 `null` 或“当前会话不是房间”；
- 缺点：普通会话也会看到一个空标签。

#### 策略 B：按当前 Session preset 动态注册/注销（推荐后续）

- 订阅 `ctx.sessions` 的当前 Session 变化；
- 当前 Session 是 `agentPreset === 'multiagent-room'` 时注册 `conversation.view`；
- 离开该 Session 时注销；
- 需要确认 `ctx.sessions` 的订阅 API 和切换时序，防止标签闪烁。

#### 策略 C：把客户端插件限定在 multiagent-room preset

- 如果 DSH 支持 preset 级 client plugin 注入，这是最干净的方式；
- 当前插件 `dsh.client` 是全局加载，暂未验证 preset 级客户端注入；
- 需作为后续 DSH 能力确认项。

**MVP 建议**：先用策略 A 验证主流程；如果用户不接受普通会话出现空标签，再做策略 B。

### 6.6 Composer 与发送路径

当前 `RoomView` 的输入框发送：

```ts
client.action({ type: 'chat', agentId: room.rootAgentId, text })
```

[../ui/room/RoomView.tsx](../ui/room/RoomView.tsx)

- 禁言/静默主持人：`rootAgentId` 仍存在，发送路径不变；
- 纯程序主持人：没有 root Agent，需要改成发到 `RoomController` 或 `UserInputFanout`；
- 本方案不改变发送路径，但需要在设计上留出扩展点：
  - `RoomConversationView` 增加 `sendMode: 'root' | 'broadcast'`；
  - 或者由 `RoomView` 接收一个 `onSend` 回调，由上层根据房间控制器类型决定。

### 6.7 样式与布局

- `RoomView` 已使用 `.rm-root { height:100%; overflow:auto; }`；
- 原生 conversation view 主体可能有自己的滚动容器，需要确认是否出现双层滚动；
- 原生会话头部已有标签栏和标题，`RoomView` 内部又有一个 `rm-header`（房间标题/模式标签），建议在 `conversation.view` 模式下隐藏重复标题：
  - 给 `RoomView` 增加 `chrome?: 'full' | 'embedded'`；
  - `embedded` 模式隐藏 `rm-header` 中的房间标题，只保留房间状态和预算提示；
  - 或让 `RoomConversationView` 使用一个精简 header。
- `RoomView` 的 `styles` 目前是组件内 `<style>`，在原生对话视图内不会和其他视图冲突；如果后续拆成 CSS 文件，需遵守 DSH 客户端插件的样式作用域。

---

## 7. 数据与状态影响

### 7.1 不改变的结构

- `rooms` / `agents` / `runs` / `tasks` / `pipeline_steps` / `checkpoints` / `approvals` / `mailbox` / `reports` / `audit`
- `RoomReadView` 的类型与 Host 查询接口
- `RoomEventLogView` 的聚合逻辑
- `RoomClient` 的请求协议
- `RoomSetup` / `MemberManager` / `RecoveryCoordinator`
- `system_notice` 的接收者与投递路径

### 7.2 新增的 UI 状态

仅新增插件客户端内存状态：

- `conversation.view` 注册生命周期；
- `RoomConversationSlot` 中的 `RoomClient` / `useRoomView` 状态；
- 可选的“视图模式”（full/chat）本地 UI 状态；
- 不写入 `rooms.configSnapshot`，除非产品需要持久化默认视图模式。

### 7.3 与多 Agent 的会话模型关系

- 每个 Agent 仍是独立 Session；
- `RoomReadView.timeline` 只是逻辑聚合视图；
- 不创建全局 transcript；
- 不改变 `filterContext` 或消息投递；
- `Chat` 标签仍对应根 Session 的原生单 Agent 对话。

---

## 8. 风险与边界

| 风险/边界 | 说明 | 处理 |
|---|---|---|
| 默认 `Chat` 不合并 | 方案 D 是新增标签页，不会让默认 Chat 显示其他 Agent 的消息 | 产品明确接受；不接受则另做 Chat 改造 |
| Tab 全局可见 | `conversation.view` 是全局 list，当前 `viewTabs()` 不按 Session 过滤 | MVP 接受空标签；后续做 preset 动态注册 |
| 房间视图重复标题 | 原生会话头部和 `RoomView` 内部都有标题 | 增加 `chrome: 'embedded'` 或精简 header |
| 双层滚动 | 原生视图容器和 `.rm-root` 都可能滚动 | 实测后只保留一层 |
| 大量历史性能 | `RoomEventLogView.list()` 每次读取所有成员 Session 全量事件 | v1 可接受；大规模时增加增量缓存/分页 |
| 纯程序主持人 | 没有 `rootAgentId` 时 composer 发送路径失效 | 预留 `onSend` / `RoomController` 接口 |
| DSH 版本差异 | `conversation.view` API 可能随版本变化 | 固定 DSH 0.2.2-rc.5 验证；升级时重跑 E2E |
| 房间设置入口 | 原生视图若隐藏右侧抽屉，用户仍需管理成员/任务/审批 | 保留“房间详情”按钮打开原 `RoomDrawer`，或在房间视图内提供入口 |

---

## 9. 测试计划

### 9.1 单元/组件测试

1. `RoomConversationView` 在 `sessionId` 对应房间存在时渲染 `RoomView`；
2. `RoomConversationView` 在房间不存在时显示加载/错误状态；
3. `RoomTimeline` 的 `messagesOnly` 模式只显示用户/Agent 消息，不显示任务/运行事件；
4. `RoomView` 的 `chrome: 'embedded'` 模式不重复渲染房间标题。

### 9.2 集成测试

在 `tests/integration/room-client.test.tsx` 增加：

- 用 mock `RoomClient` 渲染 `RoomConversationView`；
- 切换成员显示/隐藏；
- 消息文本、角色标签、广播标记正确；
- 点击“原生轨迹”触发 `openTrajectory`。

### 9.3 E2E 测试

在 `tests/e2e/dsh-room.spec.ts` 增加：

1. 创建多智能体房间；
2. 断言房间会话头部出现 `Chat` 和 `多智能体房间` 两个标签；
3. 点击「多智能体房间」；
4. 断言房间消息在原生会话主体显示；
5. 切回 `Chat`，断言仍只显示主持人对话；
6. 断言其他 Agent 的 Session 仍可单独打开；
7. 重启后标签和房间视图仍可打开。

### 9.4 手工验收

- 1440×900 与 1024×768 两档视口；
- 长消息、长历史、成员较多的情况；
- 无房间、已归档房间、只读模式；
- 普通会话不出现空白/异常标签（按策略 A/B 验证）。

---

## 10. 实施步骤

### Step 1：POC

1. 在 `ui/index.ts` 注册 `conversation.view`；
2. 复用 `RoomView` 渲染；
3. 在真实 DSH 中验证标签出现、切换、消息显示；
4. 不做 preset 过滤、不做样式精修。

### Step 2：可用性完善

1. 处理重复标题和双层滚动；
2. 增加 `chrome: 'embedded'`；
3. 处理普通会话的标签显示策略；
4. 接入 `RoomDrawer` 的入口（如需要）。

### Step 3：纯聊天模式（可选）

1. `RoomTimeline` 增加 `messagesOnly`；
2. `RoomConversationView` 提供 `chat` 模式；
3. 增加成员筛选和广播标记；
4. 保留“查看房间详情”入口。

### Step 4：与主持人改造联动

1. `RoomView` 的发送改为可注入 `onSend`；
2. 纯程序主持人场景使用 `RoomController` / `UserInputFanout`；
3. 评估是否需要禁用 `Chat` 标签。

---

## 11. 验收标准

- [ ] 原生会话窗口出现“多智能体房间”标签；
- [ ] 切换到该标签后，所有 Agent 的发言在主区域按时间展示；
- [ ] `Chat` 标签仍只显示主持人/根 Agent 的原生对话；
- [ ] 房间视图不回写 Session、不创建全局 transcript；
- [ ] 每个 Agent 的独立 Session、Prompt、工具、预算保持不变；
- [ ] 成员显示/隐藏、广播标记、原生轨迹入口可用；
- [ ] 任务/运行事件可按配置选择是否显示；
- [ ] 无房间或非房间会话不会出现异常错误；
- [ ] 不影响原有右侧栏“多智能体房间”入口；
- [ ] 测试覆盖单元、集成和 E2E 关键路径。

---

## 12. 待确认问题

1. **Tab 可见性**：`conversation.view` 是全局 list，是否接受普通会话也显示“多智能体房间”标签？是否需要 preset 动态注册？
2. **默认视图**：创建多智能体房间后，是否希望默认选中“多智能体房间”而不是 `Chat`？当前 DSH `View` preference 需要进一步确认可编程入口。
3. **视图内容**：MVP 是复用完整 `RoomView`（包含设置/抽屉），还是做纯聊天视图？
4. **房间管理入口**：原生视图是否保留 `RoomDrawer` 入口；如果不保留，成员/任务/审批从哪里进入？
5. **纯程序主持人**：如果后续取消 root Agent，`RoomView` 的发送目标改为什么？

---

## 13. 参考

### 当前 DSH 包（0.2.2-rc.5）

- `@deepseek-ai/dsh-client-ui-conversation`
  - `src/client/contract/slots.ts`
  - `src/client/skeleton/ConversationSession.tsx`
  - `src/client/skeleton/DefaultConversationViews.tsx`
  - `src/client/apply.ts`：`viewTabs()` 从 `slots.entries('conversation.view')` 生成标签
- `@deepseek-ai/dsh-client-ui-chat`
  - `src/client/apply.ts`：注册 `chat` 视图
- `@deepseek-ai/dsh-experimental-client-ui-stats`
  - `src/client/index.ts`：通过 `ctx.slots.inject('conversation.view', ...)` 注册独立视图
- `@deepseek-ai/dsh-client-ui-trajectory`
  - 注册轨迹视图

### 当前仓库文件

- [../ui/index.ts](../ui/index.ts)
- [../ui/room/RoomView.tsx](../ui/room/RoomView.tsx)
- [../ui/room/RoomTimeline.tsx](../ui/room/RoomTimeline.tsx)
- [../ui/room/MemberFilter.tsx](../ui/room/MemberFilter.tsx)
- [../ui/room-client.ts](../ui/room-client.ts)
- [../src/views/RoomEventLogView.ts](../src/views/RoomEventLogView.ts)
- [../src/views/room-read-models.ts](../src/views/room-read-models.ts)
- [../tests/integration/room-client.test.tsx](../tests/integration/room-client.test.tsx)
- [../tests/e2e/dsh-room.spec.ts](../tests/e2e/dsh-room.spec.ts)
