import { useCallback, useEffect, useRef, useState } from 'react';
import type { WorkspaceGitChange, WorkspaceGitChangesResult } from '@pi-go/protocol';
import { useHostRequest } from '../useHostRequest';

export function fileKey(file: WorkspaceGitChange) {
  return JSON.stringify([file.status, file.path]);
}

type Listing = {
  data: WorkspaceGitChangesResult;
  applied: string;
  revision: number;
};

export function useGitListing(hostId: string | null, workspaceId: string | undefined, running: boolean, turns: number) {
  const { loading, error, run } = useHostRequest<WorkspaceGitChangesResult>(hostId);
  const [view, setView] = useState<Listing>();
  const [expanded, setExpanded] = useState<string | null>();
  const [counting, setCounting] = useState(false);
  const [filter, setFilter] = useState('');
  const requested = useRef({ offset: 0, query: '' });
  const snapshot = useRef<string | undefined>(undefined);
  const scanning = useRef(false);
  const opened = useRef(false);

  const load = useCallback(function request(mode: 'refresh' | 'page' | 'count') {
    if (!hostId || !workspaceId) return;
    // A page or search must not supersede a fresh scan with the old snapshot.
    // Keep only the latest destination, even if multiple inputs were debounced.
    if (scanning.current && mode !== 'refresh') return;
    const { offset, query } = requested.current;
    const snapshotId = mode === 'refresh' ? undefined : snapshot.current;
    const count = mode === 'count';
    scanning.current = !snapshotId;
    setCounting(count);
    void run({ method: 'workspaces.gitChanges', params: {
      workspaceId, summaryOnly: true, deferCounts: !count, offset, snapshotId, query: query || undefined
    } }, result => {
      scanning.current = false;
      snapshot.current = result.snapshotId;
      if (requested.current.offset !== offset || requested.current.query !== query) {
        request('page');
        return;
      }
      requested.current.offset = result.offset ?? offset;
      setView(prev => ({
        data: result, applied: query,
        revision: (prev?.revision ?? 0) + (count && result.snapshotId === snapshotId ? 0 : 1)
      }));
      setExpanded(prev => {
        // Respect an explicit collapse, including when just one file remains.
        if (prev === null) return null;
        if ((result.totalFiles ?? result.files.length) === 1 && result.files[0]) return fileKey(result.files[0]);
        return result.files.some(f => fileKey(f) === prev) ? prev : undefined;
      });
    }, () => {
      scanning.current = false;
      if (!count) snapshot.current = undefined;
    });
  }, [hostId, workspaceId, run]);

  useEffect(() => {
    // Open immediately even mid-turn. Coalesce idle/turn updates after a
    // response, without scanning on prompt submission or streaming deltas.
    if (opened.current && running) return;
    const timer = window.setTimeout(() => {
      opened.current = true;
      load('refresh');
    }, opened.current ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [load, running, turns]);

  useEffect(() => {
    const next = filter.trim();
    if (next === requested.current.query) return;
    const timer = window.setTimeout(() => {
      requested.current = { offset: 0, query: next };
      load('page');
    }, next ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [filter, load]);

  return {
    data: view?.data, applied: view?.applied ?? '', revision: view?.revision,
    loading, error, counting, expanded, setExpanded, filter,
    search(value: string) { setExpanded(null); setFilter(value); },
    goToPage(offset: number) {
      requested.current.offset = offset;
      load('page');
    },
    refresh: () => load('refresh'),
    count: () => load('count')
  };
}
