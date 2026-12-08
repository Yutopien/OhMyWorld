/** 将房间工具接到共享应用服务，并安装 DSH 原生硬性守卫。 */
export { registerRoomTools } from './register-room-tools';
export type { RoomToolContext } from './register-room-tools';

/** 工具可见性、原生权限边界和同回合收轮检查。 */
export { RoomToolError, ToolGuard } from './ToolGuard';
export type { RoomToolAgent, RoomToolName, RoomToolTurnReader } from './ToolGuard';
