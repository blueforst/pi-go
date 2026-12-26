import { useCallback, useLayoutEffect, useRef } from 'react';

/** Leave the page, close the sheet or start over to cancel unfinished pairing. */
export function usePairingAttempt(active = true) {
  const pending = useRef<AbortController | null>(null);
  const cancel = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
  }, []);

  useLayoutEffect(() => {
    if (!active) cancel();
    return cancel;
  }, [active, cancel]);

  function begin() {
    cancel();
    pending.current = new AbortController();
    return pending.current.signal;
  }

  return { begin, cancel };
}
