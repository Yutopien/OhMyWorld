/** 独立成员的创建、冷恢复、配置变更、停止与归档。 */
export { AgentRuntime } from './AgentRuntime';
/** 运行时装配依赖与投递前检查结果。 */
export type { AgentRuntimeAdapters, AgentRuntimeContext, DeliveryAgent } from './AgentRuntime';
/** DSH 原生 Agent、作用域、启动环境及 Prompt 接口。 */
export type { AgentSetupAdapters, NativeAgent, NativeAgentContext, RuntimeRoomEnvironment, RuntimeSandbox } from './agent-setup';
export type { RuntimePrompt } from './prompt-sections';
/** 用与新建成员相同的装配逻辑绑定已经由 DSH 打开的房间主控。 */
export { setupAgent } from './agent-setup';
export type { LiveConfiguration } from './agent-setup';
/** 只读原生 Session、Inbox 和完整的用量投影。 */
export { SessionReaders } from './session-readers';
export type { RuntimeSessionSnapshot, SessionReaderContext } from './session-readers';
/** 通过 DSH 原生服务压缩空闲成员会话。 */
export { compactIdleAgent } from './agent-compaction';
