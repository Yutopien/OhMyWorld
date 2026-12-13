import { createElement, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { ComponentType, ReactNode } from 'react';
import zh from '../locale/zh.json';
import en from '../locale/en.json';
import type { RoomTrajectoryRef } from '../src/contracts';
import type { ModelReference } from '../src/types';
import { RoomClient, RoomText, RoomArtifactPreview, useRoomView } from './room-client';
import { RoomBadge, RoomView } from './room/RoomView';
import { rememberRoundtableView, ROOM_CONVERSATION_VIEW_ID } from './room/view-preference';

/** 房间界面与已认证 Host 之间的请求、变更订阅和业务错误。 */
export { RoomClient, RoomClientError } from './room-client';
/** 在 DSH 右侧栏和自由圆桌原生会话页展示房间、成员与生命周期操作。 */
export { RoomView } from './room/RoomView';
/** 可由 DSH 提供的房间消息 Markdown 渲染接口。 */
export type { RoomMessageRenderer } from './room/RoomTimeline';

const namespace = 'multiagentRoom';
const preset = 'multiagent-room';
const tabId = '@local/dsh-multiagent-room';
const tabKind = 'multiagent-room';
const conversationViewId = ROOM_CONVERSATION_VIEW_ID;

type Dispose = () => void;
type Translate = (key: string) => string;
type SlotOptions = { name: string; id?: string; key?: string; order?: number; locale: string; label?: () => string };
interface ClientContext {
  readonly slots: {
    inject(slot: string, setup: () => Dispose): Dispose;
    register<Props>(options: SlotOptions, component: ComponentType<Props>): Dispose;
  };
  readonly locale: {
    register(ns: string, dictionary: { zh: Record<string, string>; en: Record<string, string> }): Dispose;
    bind(ns: string): Translate;
  };
  readonly sidebarRight: { openTab(kind: string): void; openResource(address: string): void };
  readonly sidebarRightTabs: { register(definition: { id: string; kind: string; title: () => string }): Dispose };
  readonly uiWorkspace: { openSession(sessionId: string): void };
  readonly modelDirectories?: { directoryFor(sessionId: string): { store: NativeModelStore } };
  readonly sessions?: {
    readonly list: {
      getSnapshot(): {
        readonly ids: readonly string[];
        readonly byId: Record<string, {
          readonly projectionValues?: Record<string, unknown>;
          readonly origin?: 'subagent';
        }>;
      };
      subscribe(listener: () => void): Dispose;
    };
  };
  effect(setup: () => Dispose, name: string): void;
}

interface NativeModelStore {
  subscribe(listener: () => void): Dispose;
  getSnapshot(): { current: ModelReference | null };
}
const emptyNativeModel = { current: null };
const emptyNativeModels: NativeModelStore = { subscribe: () => () => {}, getSnapshot: () => emptyNativeModel };

interface SessionSlot {
  sessionId: string;
  useSessions<Value>(select: (state: { byId: Record<string, { projectionValues?: Record<string, unknown> }> }) => Value): Value;
  t: Translate;
  renderFactorySlot(name: 'conversation.chat.reasoning.content', props: { text: string; running: false }): ReactNode;
}

/** 依赖 DSH 已注册的槽位、语言服务、会话列表和原生会话导航。 */
export const inject = ['slots', 'locale', 'sessions', 'sidebarRight', 'sidebarRightTabs', 'uiWorkspace', 'modelDirectories'];

function localized(t: Translate, child: ReactNode) {
  return createElement(RoomText.Provider, { value: t }, child);
}

function isRoomPreset({ sessionId, useSessions }: SessionSlot): boolean {
  return useSessions(state => state.byId[sessionId]?.projectionValues?.agentPreset === preset);
}

function NavigationBadge({ sessionId, t }: SessionSlot) {
  const client = useMemo(() => new RoomClient(sessionId), [sessionId]);
  const state = useRoomView(client, 5_000);
  return state?.room ? localized(t, createElement(RoomBadge, { room: state.room })) : null;
}

/** 在原生会话内提供自由圆桌标签页、房间右侧栏和会话状态标签。 */
export function apply(ctx: ClientContext): void {
  const chinese = { ...Object.fromEntries(Object.keys(en.room).map(key => [key, key])), ...zh.room };
  ctx.effect(() => ctx.locale.register(namespace, { zh: chinese, en: en.room }), 'multiagent-room: locale');
  const t = ctx.locale.bind(namespace);
  const sessionList = ctx.sessions?.list;
  if (sessionList) {
    const checkedSessions = new Set<string>();
    ctx.effect(() => {
      const remember = (): void => {
        const state = sessionList.getSnapshot();
        for (const sessionId of state.ids) {
          if (checkedSessions.has(sessionId)) continue;
          const summary = state.byId[sessionId];
          if (!summary || summary.origin === 'subagent') continue;
          if (summary.projectionValues?.agentPreset !== preset) continue;
          checkedSessions.add(sessionId);
          void new RoomClient(sessionId).query({ type: 'room' }).then(room => {
            if (room?.mode === 'roundtable') rememberRoundtableView(sessionId);
          }).catch(() => {
            checkedSessions.delete(sessionId);
          });
        }
      };
      const dispose = sessionList.subscribe(remember);
      remember();
      return dispose;
    }, 'multiagent-room: default roundtable chat');
  }
  const openTrajectory = (ref: RoomTrajectoryRef) => ctx.uiWorkspace.openSession(ref.sessionId);

  let destination: { roomId: string; approvalId: string } | undefined;
  function openRoom(roomId: string, approvalId?: string) {
    destination = approvalId ? { roomId, approvalId } : undefined;
    ctx.uiWorkspace.openSession(roomId);
    ctx.sidebarRight.openTab(tabKind);
  }

  function OpenRoom(props: SessionSlot) {
    if (!isRoomPreset(props)) return null;
    return createElement('button', { type: 'button', onClick: () => ctx.sidebarRight.openTab(tabKind),
      'data-testid': 'multiagent-room-open', style: { padding: '4px 8px', borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l2)', color: 'inherit',
        background: 'var(--dsw-alias-bg-layer-2)', cursor: 'pointer' } }, props.t('多智能体房间'));
  }

  function RoomSurface({ sessionId, t, surface, renderFactorySlot }: Pick<SessionSlot, 'sessionId' | 't' | 'renderFactorySlot'> & {
    surface: 'sidebar' | 'roundtable';
  }) {
    const client = useMemo(() => new RoomClient(sessionId), [sessionId]);
    const initialApproval = useMemo(() => surface === 'sidebar' && destination?.roomId === sessionId
      ? destination.approvalId : undefined, [sessionId, surface]);
    useEffect(() => {
      if (initialApproval && destination?.approvalId === initialApproval) destination = undefined;
    }, [initialApproval]);
    const models = useMemo(() => ctx.modelDirectories?.directoryFor(sessionId).store ?? emptyNativeModels, [sessionId]);
    const { current } = useSyncExternalStore(models.subscribe, models.getSnapshot, models.getSnapshot);
    const openArtifact = (ref: string) => {
      const segments = ref.split('/');
      if (/[\\:\u0000]/.test(ref) || segments.some(segment => !segment || segment === '..' || segment === '.')) {
        throw new Error('产物引用必须是工作区相对路径');
      }
      const path = segments.map(encodeURIComponent).join('/');
      ctx.sidebarRight.openResource(`dsh-resource://file/session/${encodeURIComponent(sessionId)}/${path}`);
    };
    // 这个根作用域的公开工厂使用原生聊天共用的 MarkdownText。
    const renderMessage = (text: string) => renderFactorySlot('conversation.chat.reasoning.content', { text, running: false });
    return localized(t, createElement(RoomArtifactPreview.Provider, { value: openArtifact },
      createElement(RoomView, { client, openTrajectory, openRoom, initialApproval, nativeModel: current, surface, renderMessage })));
  }

  function RoomSidebar({ sessionId, t, renderFactorySlot }: SessionSlot) {
    return createElement(RoomSurface, { sessionId, t, renderFactorySlot, surface: 'sidebar' });
  }

  function RoomConversationSlot(props: SessionSlot) {
    return isRoomPreset(props)
      ? createElement(RoomSurface, { sessionId: props.sessionId, t: props.t, renderFactorySlot: props.renderFactorySlot, surface: 'roundtable' })
      : createElement('p', { role: 'status', style: { padding: 16 } }, props.t('此视图仅用于自由圆桌房间'));
  }

  function RoomNav(props: SessionSlot) {
    return isRoomPreset(props) ? createElement(NavigationBadge, props) : null;
  }

  ctx.effect(() => ctx.sidebarRightTabs.register({ id: tabId, kind: tabKind, title: () => t('多智能体房间') }), 'multiagent-room: sidebar tab');
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: tabId, locale: namespace,
  }, RoomSidebar)), 'multiagent-room: room view');
  ctx.effect(() => ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view', id: conversationViewId, order: 1, locale: namespace, label: () => t('多智能体房间'),
  }, RoomConversationSlot)), 'multiagent-room: roundtable conversation');
  for (const name of ['conversation.hero.options', 'conversation.composer.dock', 'conversation.session.header.utilities']) {
    ctx.effect(() => ctx.slots.inject(name, () => ctx.slots.register({ name, id: tabId, order: 45, locale: namespace }, OpenRoom)),
      `multiagent-room: ${name}`);
  }
  ctx.effect(() => ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
    name: 'sidebar.session.row.trailing', id: tabId, order: 45, locale: namespace,
  }, RoomNav)), 'multiagent-room: session badge');
}
