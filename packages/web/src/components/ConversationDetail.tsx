import type { OverviewWidgetContext } from '../lib/plugins';
import type { ChatItem, HostItem, WorkspaceItem } from '../store/types';
import { useAppStore } from '../store/useAppStore';
import { GitBranches } from './details/GitBranches';
import { GitChanges } from './details/GitChanges';
import { SessionUsage } from './details/SessionUsage';
import { Trajectory } from './details/Trajectory';
import { WorkspaceFiles } from './details/WorkspaceFiles';

interface DetailProps {
  tab: string;
  model: OverviewWidgetContext['activeModel'];
  host: Omit<HostItem, 'chats'> | null;
  chat: ChatItem | null;
  workspace: WorkspaceItem | null;
}

export function ConversationDetail({ tab, host, chat, workspace, model }: DetailProps) {
  const hostId = useAppStore(s => host && s.activeHostId === host.id && s.connectedHostId === host.id ? host.id : null);
  // Never carry a file preview, staged branch name or outstanding request
  // across workspace boundaries. A reconnect refreshes the same directory.
  const workspaceKey = JSON.stringify([hostId, workspace?.id, workspace?.path]);
  const sessionKey = JSON.stringify([host?.id, chat?.id]);
  const running = chat?.status === 'running';

  switch (tab) {
    case 'files':
      return <WorkspaceFiles key={workspaceKey} hostId={hostId} workspace={workspace} />;
    case 'changes':
      return <GitChanges key={workspaceKey} hostId={hostId} workspace={workspace} running={running} turns={chat?.turns.length ?? 0} />;
    case 'tree':
      return <GitBranches key={workspaceKey} hostId={hostId} workspace={workspace} running={running} />;
    case 'trajectory':
      return <Trajectory key={sessionKey} chat={chat} />;
    default:
      return <SessionUsage key={hostId + sessionKey} model={model} hostId={hostId} tab={tab} chat={chat} />;
  }
}
