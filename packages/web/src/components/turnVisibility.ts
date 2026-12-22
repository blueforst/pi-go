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
