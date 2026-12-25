import React, { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ChatItem } from '../store/useAppStore';

export interface SidebarGroup {
  key: string;
  label: string;
  wsId?: string;
  pinned?: boolean;
  chats: ChatItem[];
}

type SessionRow = { key: string; top: number } & (
  | { group: SidebarGroup }
  | { chat: ChatItem }
);

// Rows are one line with ellipsis. Keep the existing 38px tiles, 2px row gap
// and 10px between groups. The workspace heading also contains a 20px button.
const TILE_STRIDE = 40;
const SCROLL_STEP = 4 * TILE_STRIDE;
const OVERSCAN = 10 * TILE_STRIDE;

export function layoutSidebar(groups: readonly SidebarGroup[]) {
  const rows: SessionRow[] = [];
  let top = 0;
  for (const group of groups) {
    if (rows.length) top += 8;
    rows.push({ key: 'group:' + group.key, group, top });
    top += group.wsId ? 24 : 20;
    if (group.wsId && !group.chats.length) top += 32;
    for (const chat of group.chats) {
      rows.push({ key: 'chat:' + chat.id, chat, top });
      top += TILE_STRIDE;
    }
  }
  return { rows, height: Math.max(0, top - 2) };
}

export function visibleSidebarRows(
  layout: ReturnType<typeof layoutSidebar>,
  scrollTop: number,
  viewportHeight: number,
  focusedKey?: string
) {
  const { rows, height } = layout;
  if (rows.length <= 80) return rows;
  // A search or archive can shrink the list before the browser clamps scrollTop.
  const top = Math.max(0, Math.min(scrollTop, height - viewportHeight));
  const lowerBound = (offset: number) => {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (rows[mid]!.top < offset) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const first = Math.max(0, lowerBound(top - OVERSCAN) - 1);
  const end = lowerBound(top + viewportHeight + OVERSCAN);
  const visible = rows.slice(first, end);
  // A keyboard user or inline rename must not lose focus on a fast scroll.
  if (focusedKey && !visible.some(r => r.key === focusedKey)) {
    const focused = rows.find(r => r.key === focusedKey);
    if (focused && focused.top < rows[first]!.top) visible.unshift(focused);
    else if (focused) visible.push(focused);
  }
  return visible;
}

export function SidebarSessionList({
  groups, renderGroup, renderChat, onScroll, children
}: {
  groups: SidebarGroup[];
  renderGroup: (group: SidebarGroup) => ReactNode;
  renderChat: (chat: ChatItem) => ReactNode;
  onScroll: () => void;
  children?: ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const focus = useRef<string | undefined>(undefined);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(800);
  const layout = useMemo(() => layoutSidebar(groups), [groups]);

  useLayoutEffect(() => {
    const el = list.current!;
    const resize = () => setHeight(el.clientHeight);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={list}
      className="flex-1 overflow-y-auto quiet-scroll dsh-scroll-fade px-2.5 py-2"
      style={{ overflowAnchor: 'none' }}
      onScroll={event => {
        onScroll();
        setScrollTop(Math.floor(event.currentTarget.scrollTop / SCROLL_STEP) * SCROLL_STEP);
      }}
      onFocusCapture={event => { focus.current = event.target.closest<HTMLElement>('[data-session-row]')?.dataset.sessionRow; }}
      onBlurCapture={() => { focus.current = undefined; }}
    >
      {layout.rows.length > 0 ? (
        <div className="relative" style={{ height: layout.height }}>
          {visibleSidebarRows(layout, scrollTop, height, focus.current).map(row => (
            <div key={row.key} data-session-row={row.key} className="absolute inset-x-0" style={{ top: row.top }}>
              {'group' in row ? renderGroup(row.group) : renderChat(row.chat)}
            </div>
          ))}
        </div>
      ) : children}
    </div>
  );
}
