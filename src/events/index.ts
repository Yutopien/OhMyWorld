/** DSH 原生事件到内部信号的翻译与订阅。 */
export { EventHandlers } from './EventHandlers';
/** 订阅原生模型结算、重试和压缩记录，触发预算重算。 */
export { bindBudgetEvents } from './EventHandlers';
export type { EventHandlersOptions, RoomEventSource, RoomNativeEvent } from './EventHandlers';
