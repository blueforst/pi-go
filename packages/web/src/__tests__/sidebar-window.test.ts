import { describe, expect, it } from 'vitest';
import { layoutSidebar, visibleSidebarRows } from '../components/SidebarSessionList';
import type { ChatItem } from '../store/useAppStore';

function chats(n: number): ChatItem[] {
  return Array.from({ length: n }, (_, i) => ({
    id: String(i), wsId: 'w', title: 'Session ' + i, group: 'Today', model: 'Pi',
    status: 'idle', unread: false, turns: [], queuedMsg: null
  }));
}

describe('sidebar window', () => {
  it('reserves room for headings, pinned chats and empty workspace actions', () => {
    const [pinned, current] = chats(2);
    const layout = layoutSidebar([
      { key: 'pinned', label: 'Pinned', chats: [pinned!] },
      { key: 'empty', label: 'Empty', wsId: 'e', chats: [] },
      { key: 'w', label: 'Work', wsId: 'w', chats: [current!] }
    ]);
    expect(layout.rows.map(r => [r.key, r.top])).toEqual([
      ['group:pinned', 0], ['chat:0', 20], ['group:empty', 68], ['group:w', 132], ['chat:1', 156]
    ]);
    expect(layout.height).toBe(194);
    expect(visibleSidebarRows(layout, 9000, 0)).toBe(layout.rows);
    expect(layoutSidebar([])).toEqual({ rows: [], height: 0 });
  });

  it('keeps every visible row mounted with bounded overscan for 10,000 sessions', () => {
    const layout = layoutSidebar([{ key: 'today', label: 'Today', chats: chats(10_000) }]);
    for (const top of [0, 18, 9050, 256000, layout.height - 640, layout.height + 1e6]) {
      const rendered = visibleSidebarRows(layout, Math.floor(top / 160) * 160, 640);
      const actual = Math.min(top, layout.height - 640);
      expect(rendered.length).toBeLessThan(40);
      expect(rendered[0]!.top).toBeLessThanOrEqual(actual);
      expect(rendered.at(-1)!.top + 40).toBeGreaterThanOrEqual(actual + 640);
    }
  });

  it('retains an offscreen focused control in DOM order without duplicating it', () => {
    const layout = layoutSidebar([{ key: 'today', label: 'Today', chats: chats(1000) }]);
    for (const key of ['chat:0', 'chat:400', 'chat:999']) {
      const rows = visibleSidebarRows(layout, 16000, 600, key);
      expect(rows.filter(row => row.key === key)).toHaveLength(1);
      expect(rows.every((row, i) => !i || row.top > rows[i - 1]!.top)).toBe(true);
    }
    expect(visibleSidebarRows(layout, 16000, 600, 'gone')).toEqual(visibleSidebarRows(layout, 16000, 600));
  });
});
