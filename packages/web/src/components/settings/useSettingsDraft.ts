import { useLayoutEffect, useState } from 'react';

interface Edit<T> {
  scope: string;
  base: T;
  value: T;
}

/**
 * Follow the latest server snapshot until the first edit. Hold on to local
 * input across refreshes, pushes and reconnects, including partially typed
 * separators that may normalize to the previous value.
 * Pass a stable snapshot and compare the values that would actually be saved.
 */
export function useSettingsDraft<T>(
  source: T,
  equal: (left: T, right: T) => boolean = Object.is,
  scope = ''
) {
  const [local, setLocal] = useState<Edit<T> | null>(null);
  const edit = local?.scope === scope ? local : null;
  const dirty = !!edit && !equal(edit.value, source);

  useLayoutEffect(() => {
    setLocal(prev => {
      if (!prev || prev.scope !== scope) return null;
      if (prev.base === source) return prev;
      // The server accepted this draft, or the user only changed formatting.
      return equal(prev.value, source) || equal(prev.value, prev.base) ? null : prev;
    });
  }, [scope, source, equal]);

  function update(change: (previous: T) => T) {
    setLocal(prev => {
      const current = prev?.scope === scope ? prev : null;
      return { scope, base: current?.base ?? source, value: change(current?.value ?? source) };
    });
  }

  return {
    draft: edit?.value ?? source,
    dirty,
    conflict: dirty && edit.base !== source && !equal(edit.base, source),
    update,
    reset: () => setLocal(null)
  };
}
