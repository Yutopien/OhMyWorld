/** 房间不能绕开成员账本，另启原生子树或向其投递。 */
export const nativeMessagingTools: ReadonlySet<string> = new Set([
  'send_message', 'subagent', 'subagent_fork', 'list_agents', 'wait_agent', 'interrupt_agent', 'workflow',
]);
