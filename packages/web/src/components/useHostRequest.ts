import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { liveTransport } from '../lib/runtime';
import type { HostRequest } from '../store/actionContext';
import { useAppStore } from '../store/useAppStore';

interface Resource<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
}

function targets(hostId: string | null) {
  const state = useAppStore.getState();
  return Boolean(hostId && state.activeHostId === hostId && state.connectedHostId === hostId &&
    liveTransport.isConnected && liveTransport.targetHostId === hostId);
}

/** One mounted panel owns the current request for one resource. A new request,
 * explicit reset or leaving the panel retires both success and error callbacks. */
export function useHostRequest<T>(hostId: string | null, timeoutMs?: number) {
  const [state, setState] = useState<Resource<T>>({ data: null, loading: false, error: null });
  const generation = useRef(0);
  useLayoutEffect(() => () => { ++generation.current; }, [hostId]);

  const reset = useCallback(() => {
    ++generation.current;
    setState({ data: null, loading: false, error: null });
  }, []);

  const run = useCallback(async (request: HostRequest, onSuccess?: (value: T) => void, onError?: (message: string) => void) => {
    if (!targets(hostId)) return;
    const id = ++generation.current;
    const current = () => generation.current === id && targets(hostId);
    setState(prev => ({ ...prev, loading: true, error: null }));
    let data: T;
    try {
      data = timeoutMs === undefined
        ? await liveTransport.rpc<T>(request)
        : await liveTransport.rpc<T>(request, { timeoutMs });
    } catch (err) {
      if (!current()) return;
      const error = err instanceof Error ? err.message : String(err);
      setState(prev => ({ ...prev, loading: false, error }));
      onError?.(error);
      return;
    }
    if (!current()) return;
    setState({ data, loading: false, error: null });
    onSuccess?.(data);
  }, [hostId, timeoutMs]);

  return { ...state, run, reset };
}
