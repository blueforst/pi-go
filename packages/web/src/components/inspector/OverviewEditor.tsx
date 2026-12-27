import { useState, type PointerEvent } from 'react';
import { ArrowCounterClockwise, DotsSixVertical, Minus, Plus } from '@phosphor-icons/react';
import type { OverviewCardSlot, OverviewWidgetContext } from '../../lib/plugins';
import { useAppFields } from '../../store/useAppFields';

interface Drag {
  id: string;
  pointer: number;
  startY: number;
  from: number;
  to: number;
  offset: number;
  slots: DOMRect[];
}

export function OverviewEditor({ active, available, context }: {
  active: OverviewCardSlot[];
  available: OverviewCardSlot[];
  context: OverviewWidgetContext;
}) {
  const { moveOverviewWidget, reorderOverviewWidget, toggleOverviewWidget, resetOverviewWidgets } = useAppFields(
    'moveOverviewWidget', 'reorderOverviewWidget', 'toggleOverviewWidget', 'resetOverviewWidgets'
  );
  const ids = active.map(w => w.id);
  const [drag, setDrag] = useState<Drag | null>(null);

  // Keep capture on the stable list, not a row that moves under the pointer.
  // Measure once, preview locally and only persist on a successful drop.
  const start = (e: PointerEvent<HTMLDivElement>) => {
    if (drag || !e.isPrimary || e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('[data-no-drag]') || (e.pointerType === 'touch' && !target.closest('[data-grip]'))) return;
    const row = target.closest<HTMLElement>('[data-widget]');
    const id = row?.dataset.widget;
    if (!id || !ids.includes(id)) return;
    e.preventDefault();
    const slots = Array.from(e.currentTarget.children, child => child.getBoundingClientRect());
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ id, pointer: e.pointerId, from: ids.indexOf(id), to: ids.indexOf(id), startY: e.clientY, offset: 0, slots });
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag || e.pointerId !== drag.pointer) return;
    const { slots, from } = drag;
    const origin = slots[from]!;
    const y = origin.top + e.clientY - drag.startY;
    const middle = y + origin.height / 2;
    let to = from;
    while (to > 0 && middle < slots[to - 1]!.top + slots[to - 1]!.height / 2) to--;
    while (to < slots.length - 1 && middle > slots[to + 1]!.top + slots[to + 1]!.height / 2) to++;
    const top = to > from ? slots[to]!.bottom - origin.height : slots[to]!.top;
    setDrag({ ...drag, to, offset: y - top });
  };
  const order = [...active];
  const current = drag && drag.slots.length === active.length && active[drag.from]?.id === drag.id ? drag : null;
  if (current) order.splice(current.to, 0, ...order.splice(current.from, 1));

  const list = (title: string, items: OverviewCardSlot[], enabled: boolean) => (
    <section aria-label={title} className="inspector-card">
      <h3 className="inspector-heading">
        <span>{title} · {items.length}</span>
        {enabled && <span className="text-xs font-normal dsh-text-sec">拖动或用 ↑ ↓ 排序</span>}
      </h3>
      {items.length === 0 ? <p className="inspector-empty">从下方添加要显示的组件</p> : (
        <div className="inspector-widgets" onPointerDown={enabled ? start : undefined}
          onPointerMove={enabled ? move : undefined} onLostPointerCapture={() => setDrag(null)}
          onPointerCancel={() => setDrag(null)} onPointerUp={e => {
            if (current && e.pointerId === current.pointer) {
              reorderOverviewWidget(current.id, current.to, ids);
              setDrag(null);
            }
          }}>
          {items.map((w) => (
            <div key={w.id} data-widget={w.id} data-enabled={enabled} data-dragging={current?.id === w.id || undefined}
              style={current?.id === w.id ? { transform: `translateY(${current.offset}px)` } : undefined}>
              <div className="flex items-center gap-2 min-w-0">
                {enabled && (
                  <button type="button" data-grip className="dsh-key-btn" aria-label={`拖动调整 ${w.title} 顺序`}
                    title="拖动调整顺序（支持方向键 ↑↓）" aria-keyshortcuts="ArrowUp ArrowDown"
                    onKeyDown={e => {
                      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
                      e.preventDefault();
                      if (!drag) moveOverviewWidget(w.id, e.key === 'ArrowDown' ? 1 : -1, ids);
                    }}>
                    <DotsSixVertical weight="bold" size={17} />
                  </button>
                )}
                <div className="flex-1 min-w-0">
                  <div className="text-[13px] font-medium truncate" title={w.title}>
                    {w.title}
                    {w.category === 'plugin' && <span className="ml-1.5 text-[11px] dsh-text-sec">{w.pluginName || w.pluginId}</span>}
                  </div>
                  {w.description && <p className="text-xs dsh-text-sec mt-1 leading-relaxed">{w.description}</p>}
                </div>
                <button type="button" data-no-drag className="dsh-key-btn flex items-center justify-center shrink-0 w-8 h-8"
                  title={enabled ? '移除组件' : '添加组件'} aria-label={`${enabled ? '移除' : '添加'} ${w.title}`}
                  data-active={!enabled} onClick={() => toggleOverviewWidget(w.id, ids)}>
                  {enabled ? <Minus size={16} /> : <Plus size={16} weight="bold" />}
                </button>
              </div>
              {w.renderPreview && (
                <div data-no-drag className="mt-2 rounded-lg p-2 text-xs bg-[var(--dsh-pill-bg)]">{w.renderPreview(context)}</div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );

  return (
    <>
      {list('已启用组件', order, true)}
      {available.length > 0 && list('可添加组件', available, false)}
      <button type="button" onClick={resetOverviewWidgets}
        className="dsh-key-btn w-full h-9 flex items-center justify-center gap-2 text-xs font-medium">
        <ArrowCounterClockwise size={15} />恢复默认概览布局
      </button>
    </>
  );
}
