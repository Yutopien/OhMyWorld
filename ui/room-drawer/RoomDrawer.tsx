/** @jsxRuntime automatic */
import { useId, useState } from 'react';
import type { RoomExecutionRef, RoomReadView, RoomTrajectoryRef } from '../../src/contracts';
import { useRoomText } from '../room-client';
import type { RoomClient } from '../room-client';
import { WorktreesTab } from './WorktreesTab';
import { ArtifactsTab } from './ArtifactsTab';
import { ApprovalsTab } from './ApprovalsTab';
import { MembersTab } from './MembersTab';
import { NodeGraphTab } from './NodeGraphTab';
import { RecoveryTab } from './RecoveryTab';
import { TaskBoardTab } from './TaskBoardTab';

export interface RoomDrawerProps {
  room: RoomReadView;
  initialApproval?: string | undefined;
  client: RoomClient;
  readOnly: boolean;
  openAgent: (agentId: string) => void;
  openTrajectory: (ref: RoomTrajectoryRef) => void;
}

type DrawerTab = 'members' | 'nodes' | 'tasks' | 'approvals' | 'recovery' | 'artifacts' | 'trees';

export function RoomDrawer(props: RoomDrawerProps) {
  return <RoomDrawerContent key={props.room.roomId} {...props} />;
}

function RoomDrawerContent(props: RoomDrawerProps) {
  const [tab, setTab] = useState<DrawerTab>(props.initialApproval ? 'approvals' : 'members');
  const [focusedExecution, setFocusedExecution] = useState<{ ref: RoomExecutionRef; history: boolean }>();
  const id = useId();
  const t = useRoomText();
  const tabs: [DrawerTab, string, number?][] = [
    ['members', t('成员')], ['nodes', t('节点图')], ['tasks', t('任务板')],
    ['approvals', t('审批'), props.room.pendingApprovalCount],
    ['recovery', t('待恢复'), props.room.pendingRecoveryCount], ['artifacts', t('产物库')],
  ];
  if (props.room.configSnapshot.gitWorktrees) tabs.push(['trees', t('工作树')]);
  const openExecution = (ref: RoomExecutionRef, history = false) => {
    setFocusedExecution({ ref, history });
    setTab('tasks');
  };
  const currentIndex = tabs.findIndex(([name]) => tab === name);

  return <aside className="room-drawer" aria-label={t('房间抽屉')}>
    <div role="tablist" aria-label={t('房间管理')} className="room-drawer-tabs" onKeyDown={event => {
      const index = {
        ArrowLeft: (currentIndex + tabs.length - 1) % tabs.length,
        ArrowRight: (currentIndex + 1) % tabs.length,
        Home: 0, End: tabs.length - 1,
      }[event.key];
      if (index === undefined) return;
      const next = tabs[index]?.[0];
      if (!next) return;
      event.preventDefault();
      setTab(next);
      event.currentTarget.ownerDocument.getElementById(`${id}-${next}`)?.focus();
    }}>
      {tabs.map(([name, label, count]) => <button key={name} id={`${id}-${name}`} type="button" role="tab"
        aria-selected={tab === name} aria-controls={`${id}-panel`} tabIndex={tab === name ? 0 : -1}
        onClick={() => setTab(name)}>{label}{count ? ` (${count})` : ''}</button>)}
    </div>
    <div role="tabpanel" tabIndex={0} id={`${id}-panel`} aria-labelledby={`${id}-${tab}`}>
      {tab === 'members' && <MembersTab {...props} />}
      {tab === 'nodes' && <NodeGraphTab {...props} openExecution={openExecution} />}
      {tab === 'tasks' && <TaskBoardTab {...props} focusedExecution={focusedExecution} />}
      {tab === 'approvals' && <ApprovalsTab {...props} openExecution={openExecution} />}
      {tab === 'trees' && <WorktreesTab {...props} />}
      {tab === 'artifacts' && <ArtifactsTab client={props.client} openExecution={openExecution} />}
      {tab === 'recovery' && <RecoveryTab {...props} openExecution={openExecution} />}
    </div>
  </aside>;
}
