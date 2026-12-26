import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import type { CtxStatusResult } from '@pi-go/protocol';
import { liveTransport } from '../lib/runtime';
import { useAppStore } from '../store/useAppStore';
import { contextKey, ContextStatusCache } from './contextStatus';

const cache = new ContextStatusCache();

export function useContextStatus(sessionId: string | null, workspaceId: string | null, signal: string) {
  const hostId = useAppStore(s => s.activeHostId === s.connectedHostId ? s.connectedHostId : null);
  const key = hostId && contextKey(hostId, workspaceId, sessionId);
  const entry = useSyncExternalStore(cache.subscribe, () => cache.get(key), () => undefined);
  const timer = useRef<number | undefined>(undefined);

  const load = useCallback((manual: boolean) => {
    if (!key || !liveTransport.isConnected || liveTransport.targetHostId !== hostId) return;
    void cache.load(key, signal, manual, () => liveTransport.rpc<CtxStatusResult>({
      method: 'sessions.ctxStatus',
      params: {
        ...(sessionId && !sessionId.startsWith('pending-') ? { sessionId } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        refresh: manual
      }
    }));
  }, [key, hostId, sessionId, workspaceId, signal]);

  useEffect(() => { load(false); }, [load]);
  // An explicit refresh can send /ctx-status to Pi. Do not dispatch one
  // for a previous view after changing Host, workspace or session.
  useLayoutEffect(() => () => window.clearTimeout(timer.current), [key]);
  const refresh = () => {
    window.clearTimeout(timer.current);
    load(true);
  };
  const currentRefresh = useRef(refresh);
  useLayoutEffect(() => { currentRefresh.current = refresh; });
  const refreshSoon = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => currentRefresh.current(), 700);
  };

  return {
    connected: Boolean(hostId), data: entry?.data ?? null,
    error: entry?.error ?? null, loading: entry?.loading ?? false,
    refresh, refreshSoon
  };
}
