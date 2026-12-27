import { describe, expect, it } from 'vitest';
import { sessionReferences } from '@pi-go/protocol';
import { pastedSessionMention, referenceIssue } from '../store/sessionReferences';
import type { HostItem } from '../store/types';

const state = {
  activeHostId: 'a', activeChatId: 'current', sessionReferencesSupported: true, hostCommands: [],
  hosts: [
    { id: 'a', chats: [{ id: 'current' }, { id: 'sess-ab_CD-123' }, { id: 'archived', archived: true }, { id: 'pending-new' }] },
    { id: 'b', chats: [{ id: 'other' }] }
  ] as HostItem[]
};

describe('session reference composer', () => {
  it('converts only an exact, stable ID belonging to another conversation on the selected Host', () => {
    expect(pastedSessionMention(state, '  sess-ab_CD-123\n')).toBe('@会话(sess-ab_CD-123)');
    expect(pastedSessionMention(state, 'archived')).toBe('@会话(archived)');
    for (const text of ['current', 'other', 'pending-new', 'log: sess-ab_CD-123', 'sess-ab_CD-123/file', '']) {
      expect(pastedSessionMention(state, text)).toBeNull();
    }
  });

  it('keeps distinct ranges and deduplicates repeats', () => {
    expect(sessionReferences('a @会话(x#2) @会话(x#2) b @会话(x) @会话(y.z)')).toEqual([
      { sessionId: 'x', firstTurn: 2 }, { sessionId: 'x' }, { sessionId: 'y.z' }
    ]);
    expect(sessionReferences('sess-ab_CD-123, pending-new, @会话(../a)')).toEqual([]);
  });

  it('revalidates the destination at send time and preserves plain IDs on older hosts', () => {
    const tag = '@会话(archived)';
    expect(referenceIssue(state, tag)).toBeNull();
    expect(referenceIssue(state, '/name ' + tag)).toContain('斜杠指令');
    expect(referenceIssue(state, '@会话(other)')).toContain('找不到');
    expect(referenceIssue(state, '@会话(current)')).toContain('当前会话');
    expect(referenceIssue(state, '@会话(a) @会话(b) @会话(c) @会话(d)')).toContain('最多引用');
    expect(referenceIssue({ ...state, activeHostId: 'b' }, tag)).toContain('找不到');
    expect(referenceIssue({ ...state, sessionReferencesSupported: false }, tag)).toContain('更新 Host');
    expect(referenceIssue({ ...state, sessionReferencesSupported: false }, 'sess-ab_CD-123')).toBeNull();
  });
});
