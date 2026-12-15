import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { ROOM_HOST_PATH } from '../src/contracts';
import type {
  RoomAction, RoomApprovalView, RoomChangeCursor, RoomChangePoll, RoomHostRequest, RoomHostResult,
  RoomQuery, RoomQueryValue, RoomReadView, RoomReportDetailView, RoomSkillOption, RoomTimelineEventView,
} from '../src/contracts';
import type { JsonValue } from '../src/types';

type QueryResult<Query extends RoomQuery> = Query extends { type: 'room' } ? RoomReadView :
  Query extends { type: 'memory' } ? import('../src/contracts').RoomMemory :
  Query extends { type: 'recall' } ? import('../src/contracts').RecalledMessage :
  Query extends { type: 'experimentSteps' } ? { steps: { id: string; label: string; text: string }[] } :
  Query extends { type: 'artifacts' } ? readonly import('../src/types').ArtifactRecord[] :
  Query extends { type: 'treeMembers' } ? { agentId: string; name: string }[] :
  Query extends { type: 'inspectTree' } ? import('../src/domain/GitWorktrees').TreeStatus :
  Query extends { type: 'verifyArtifact' } ? import('../src/contracts/room-actions').ArtifactCheck :
  Query extends { type: 'dashboard' } ? readonly import('../src/contracts').RoomDashboardEntry[] :
  Query extends { type: 'timeline' } ? readonly RoomTimelineEventView[] :
  Query extends { type: 'approvals' } ? readonly RoomApprovalView[] :
  Query extends { type: 'report' } ? RoomReportDetailView :
  Query extends { type: 'skills' } ? readonly RoomSkillOption[] : JsonValue;

type ActionResult<Action extends RoomAction> = Action extends { type: 'openReport' | 'markReportRead' }
  ? RoomReportDetailView : Action extends { type: 'experiment' } ? ExperimentResult : JsonValue;

export type ExperimentResult = { provider: string; model: string; results: { text: string; tokens?: number }[] };

type RoomRequest = RoomHostRequest extends infer Request
  ? Request extends RoomHostRequest ? Omit<Request, 'roomId'> : never : never;

/** 保留 Host 的业务错误码，便于界面给出准确反馈。 */
export class RoomClientError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** 以 DSH 已认证的 Web 会话查询房间、执行用户操作和跟踪已提交更新。 */
export class RoomClient {
  private readonly listeners = new Set<() => void>();

  constructor(readonly roomId: string, private readonly transport: typeof fetch = (...args) => fetch(...args)) {}

  query<Query extends RoomQuery>(query: Query, signal?: AbortSignal): Promise<QueryResult<Query>> {
    return this.request<RoomQueryValue>({ operation: 'query', query }, signal) as Promise<QueryResult<Query>>;
  }

  async action<Action extends RoomAction>(action: Action): Promise<ActionResult<Action>> {
    let result: ActionResult<Action>;
    try {
      result = await this.request<ActionResult<Action>>({ operation: 'action', action });
    } catch (error) {
      // 任务树复核失败时，审批决定和失败原因已经提交。
      if (error instanceof RoomClientError && error.code === 'plan/invalid-tree' &&
          (action.type === 'approve' || action.type === 'retryPlanMaterialization')) {
        for (const listener of this.listeners) listener();
      }
      throw error;
    }
    for (const listener of this.listeners) listener();
    return result;
  }

  changes(cursor?: RoomChangeCursor, signal?: AbortSignal): Promise<RoomChangePoll> {
    return this.request({ operation: 'changes', ...(cursor && { cursor }) }, signal);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private async request<Value>(request: RoomRequest, signal?: AbortSignal): Promise<Value> {
    const response = await this.transport(ROOM_HOST_PATH, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...request, roomId: this.roomId }),
      ...(signal && { signal }),
    });
    const result: RoomHostResult<Value> | null = await response.json().catch(() => null);
    if (result?.ok === false) throw new RoomClientError(result.error.code, result.error.message);
    if (!response.ok || result?.ok !== true) throw new RoomClientError('room/transport', `HTTP ${response.status}`);
    return result.value;
  }
}

export const RoomText = createContext<(key: string) => string>(key => key);

/** 在当前房间所属的原生 Session 工作区中预览产物。 */
export const RoomArtifactPreview = createContext<((ref: string) => void) | undefined>(undefined);

/** 使用插件注册到 DSH 的中英文文案。 */
export function useRoomText(): (key: string) => string { return useContext(RoomText); }

/** 统一显示业务错误，表单可以保留已填输入以便修正后重试。 */
export function roomErrorText(error: unknown, translate: (key: string) => string = key => key): string {
  if (error instanceof RoomClientError) {
    if (error.code === 'room/transport') return `${translate('房间请求失败')} (${error.message})`;
    const label = roomErrorLabels[error.code];
    if (label) return translate(label);
  }
  return error instanceof Error ? error.message : String(error);
}

/** 串行提交界面操作，保留失败反馈供用户重试。 */
export function useRoomOperation() {
  const t = useRoomText();
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function perform(work: () => Promise<unknown>): Promise<boolean> {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    setError('');
    try {
      await work();
      return true;
    } catch (error) {
      setError(roomErrorText(error, t));
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  return { busy, error, perform, setError };
}

const roomErrorLabels: Readonly<Record<string, string>> = {
  'room/forbidden': '当前用户无权访问此房间或工作区',
  'room/model-unavailable': '模型或渠道不可用，请检查 DSH 的提供商设置。',
  'room/skill-catalog-incomplete': 'DSH 技能目录暂未读取完整，请重试',
  'room/skill-catalog-unavailable': '当前 Host 无法读取 DSH 技能目录',
  'prompt-version-conflict': '提示词版本冲突，请核对最新版本后重试',
  'task/version-conflict': '任务版本已变化，请重新打开编辑表单',
  'task/plan-required': '请先批准计划并等待任务创建完成',
};

/** 打开房间时拉取视图，游标改变时刷新，切换会话时撤销旧请求。 */
export function useRoomView(client: RoomClient, intervalMs = 1_500) {
  const [result, setResult] = useState<{ client: RoomClient; room?: RoomReadView; error?: unknown }>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let cursor: RoomChangeCursor | undefined;
    let pending = false;
    let dirty = true;
    let timer: ReturnType<typeof setTimeout>;

    const refresh = async () => {
      if (pending) return;
      pending = true;
      clearTimeout(timer);
      try {
        const change = await client.changes(cursor, signal);
        if (dirty || change.changed) {
          dirty = false;
          const room = await client.query({ type: 'room' }, signal);
          if (!signal.aborted) setResult({ client, room });
        }
        cursor = change.cursor;
      } catch (error) {
        dirty = true;
        if (!signal.aborted) setResult(previous => ({ client, error,
          ...(previous?.client === client && previous.room !== undefined && { room: previous.room }) }));
      } finally {
        pending = false;
        if (!signal.aborted) timer = setTimeout(() => { void refresh(); }, intervalMs);
      }
    };
    const unsubscribe = client.subscribe(() => { dirty = true; void refresh(); });
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); unsubscribe(); };
  }, [client, intervalMs]);
  return result?.client === client ? result : undefined;
}
