// Share a single observer across the scroll pane. Measure before unmounting
// rich content so a prepended page or a tall code block keeps its scroll space.
export function createTurnObserver() {
  const listeners = new Map<Element, (height: number | null) => void>();
  let observer: IntersectionObserver | undefined;
  return (el: HTMLElement, update: (height: number | null) => void) => {
    if (typeof IntersectionObserver === 'undefined') return;
    observer ??= new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            listeners.get(entry.target)?.(null);
            continue;
          }
          const height = entry.boundingClientRect.height;
          if (!height || entry.target.contains(document.activeElement)) continue;
          const selection = window.getSelection();
          if (selection && !selection.isCollapsed && selection.containsNode(entry.target, true)) continue;
          listeners.get(entry.target)?.(height);
        }
      },
      { root: el.closest('[data-chat-scroll]'), rootMargin: '1200px 0px' }
    );
    listeners.set(el, update);
    observer.observe(el);
    return () => {
      listeners.delete(el);
      observer?.unobserve(el);
      if (listeners.size === 0) {
        observer?.disconnect();
        observer = undefined;
      }
    };
  };
}

export interface VisibleTurnAnchor {
  turnId: string;
  viewportTop: number;
}

/**
 * Prefetch older/newer history two viewports ahead of the scroll boundary
 * (ZCode pattern) so continuous scrolling stays seamless without hitting spinners.
 */
export function historyPrefetchTriggerPx(viewportHeight: number): number {
  const h = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0;
  return Math.max(240, Math.round(h * 2));
}

/**
 * Binary-search the first turn row intersecting or below the viewport top edge
 * (DeepSeek Harness pattern). Works across both mounted rows and height placeholders.
 */
export function captureVisibleTurnAnchor(scroller: HTMLElement): VisibleTurnAnchor | null {
  const nodes = scroller.querySelectorAll<HTMLElement>('[data-turn-id]');
  if (nodes.length === 0) return null;
  const scrollerTop = scroller.getBoundingClientRect().top;

  let lo = 0;
  let hi = nodes.length - 1;
  let foundIdx = nodes.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const rect = nodes[mid]!.getBoundingClientRect();
    if (rect.bottom > scrollerTop + 1) {
      foundIdx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  const target = nodes[foundIdx];
  const turnId = target?.getAttribute('data-turn-id');
  if (!target || !turnId) return null;
  return {
    turnId,
    viewportTop: target.getBoundingClientRect().top - scrollerTop
  };
}

/**
 * Compensate scrollTop so the previously anchored turn stays at the exact same
 * visual offset after prepending/appending turns or reclaiming the opposite end.
 */
export function restoreVisibleTurnAnchor(scroller: HTMLElement, anchor: VisibleTurnAnchor): boolean {
  const nodes = scroller.querySelectorAll<HTMLElement>('[data-turn-id]');
  let target: HTMLElement | null = null;
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i]!.getAttribute('data-turn-id') === anchor.turnId) {
      target = nodes[i]!;
      break;
    }
  }
  if (!target) return false;
  const scrollerTop = scroller.getBoundingClientRect().top;
  const currentViewportTop = target.getBoundingClientRect().top - scrollerTop;
  const delta = currentViewportTop - anchor.viewportTop;
  if (Math.abs(delta) >= 0.5) {
    scroller.scrollTop += delta;
  }
  return true;
}

