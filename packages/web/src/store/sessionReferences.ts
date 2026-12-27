import { MAX_SESSION_REFERENCES, sessionMention, sessionReferences } from '@pi-go/protocol';
import { isSlashCommand } from '../lib/commands';
import { isPendingChatId, selectActiveHost } from './sessionSelectors';
import type { AppState } from './types';

type State = Pick<AppState, 'hosts' | 'activeHostId' | 'activeChatId' | 'hostCommands' | 'sessionReferencesSupported'>;

export function referenceIssue(state: State, text: string): string | null {
  const refs = sessionReferences(text);
  if (!refs.length) return null;
  if (!state.sessionReferencesSupported) return '当前宿主机不支持会话引用，请更新 Host 后重试';
  if (isSlashCommand(text.trim(), state.hostCommands)) return '请将斜杠指令和会话引用分开发送';
  if (refs.length > MAX_SESSION_REFERENCES) return '每条消息最多引用 ' + MAX_SESSION_REFERENCES + ' 个会话片段';
  const host = selectActiveHost(state);
  for (const { sessionId } of refs) {
    if (sessionId === state.activeChatId) return '不能引用当前会话，请选择另一个会话';
    if (isPendingChatId(sessionId) || !host?.chats.some(c => c.id === sessionId)) {
      return '当前宿主机找不到引用的会话，请检查会话 ID';
    }
  }
  return null;
}

/** Only convert an exact ID pasted on its own. Never interpret arbitrary text,
 * logs, URLs or a different Host's IDs as permission to quote a session. */
export function pastedSessionMention(state: State, text: string): string | null {
  const sessionId = text.trim();
  if (!/^[\w-][\w.-]{0,127}$/.test(sessionId) || isPendingChatId(sessionId) ||
      sessionId === state.activeChatId || !selectActiveHost(state)?.chats.some(c => c.id === sessionId)) return null;
  return sessionMention({ sessionId });
}
