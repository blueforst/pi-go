import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  WORKSPACE_BRANCH_PAGE_SIZE as PAGE,
  type WorkspaceGitBranchesResult, type WorkspaceGitBranchItem
} from '@pi-go/protocol';
import { useAppFields } from '../../store/useAppFields';
import { useHostRequest } from '../useHostRequest';

interface Selection {
  query: string;
  localOffset: number;
  remoteOffset?: number;
}

const initial: Selection = { query: '', localOffset: 0 };

// Earlier Hosts ignore the page option. Keep filtering their response locally
// and still limit the number of rows mounted in the WebView.
function legacyPage(items: WorkspaceGitBranchItem[], query: string, offset?: number) {
  const matches = query ? items.filter(row =>
    row.name.toLowerCase().includes(query) || row.lastCommitSubject.toLowerCase().includes(query)
  ) : items;
  const start = Math.max(0, Math.min(offset ?? 0, Math.floor((matches.length - 1) / PAGE) * PAGE));
  return { items: offset === undefined ? [] : matches.slice(start, start + PAGE), total: matches.length, start };
}

export function useGitBranches(hostId: string | null, workspaceId: string | undefined, running: boolean) {
  const { data, loading, error, run } = useHostRequest<WorkspaceGitBranchesResult>(hostId);
  const { showToast } = useAppFields('showToast');
  const [filter, setFilter] = useState('');
  const [shown, setShown] = useState(initial);
  const [switching, setSwitching] = useState<string | null>(null);
  const requested = useRef(initial);
  const snapshot = useRef<string | undefined>(undefined);
  const legacy = useRef(false);
  const checkout = useRef(false);
  const opened = useRef(false);

  const accept = useCallback((result: WorkspaceGitBranchesResult, next: Selection) => {
    legacy.current = result.isGitRepo && !result.page && !result.refreshRequired;
    snapshot.current = result.page?.snapshotId;
    requested.current = result.page ? {
      query: next.query, localOffset: result.page.localOffset, remoteOffset: result.page.remoteOffset
    } : next;
    setShown(requested.current);
  }, []);

  const load = useCallback((next: Selection, refresh = false) => {
    if (!workspaceId || checkout.current) return;
    requested.current = next;
    if (refresh) snapshot.current = undefined;
    if (!refresh && legacy.current) {
      setShown(next);
      return;
    }
    void run({
      method: 'workspaces.gitBranches', params: { workspaceId, page: { ...next, snapshotId: snapshot.current } }
    }, result => accept(result, next));
  }, [workspaceId, run, accept]);

  useEffect(() => {
    if (opened.current && running) return;
    opened.current = true;
    load(requested.current, true);
  }, [load, running]);

  const query = filter.trim();
  useEffect(() => {
    if (requested.current.query === query) return;
    const timer = window.setTimeout(() => {
      load({ query, localOffset: 0, remoteOffset: query ? 0 : undefined });
    }, query ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [load, query]);

  const page = useMemo(() => {
    if (data?.page) return { ...data.page, local: data.local, remote: data.remote };
    const text = shown.query.toLowerCase();
    const local = legacyPage(data?.local ?? [], text, shown.localOffset);
    const remote = legacyPage(data?.remote ?? [], text, shown.remoteOffset);
    return { local: local.items, localTotal: local.total, localOffset: local.start,
      remote: remote.items, remoteTotal: remote.total, remoteOffset: remote.start };
  }, [data, shown]);

  const filtering = query !== shown.query;
  const busy = loading || filtering || switching !== null;
  function toggleRemote() {
    if (shown.remoteOffset === undefined) {
      load({ ...shown, remoteOffset: 0 });
    } else {
      requested.current = { ...shown, remoteOffset: undefined };
      setShown(requested.current);
    }
  }

  async function switchTo(branch: string, create: boolean, onSuccess: () => void) {
    const clean = branch.trim();
    if (!hostId || !workspaceId || !clean || checkout.current || busy || running) return;
    checkout.current = true;
    setSwitching(clean);
    try {
      await run({ method: 'workspaces.gitCheckout', params: {
        workspaceId, branch: clean, create, refreshSeparately: true
      } }, result => {
        accept(result, initial);
        setFilter('');
        onSuccess();
        showToast(create ? `已创建并切换到分支 ${clean}` : `已切换到分支 ${clean}`);
        if (result.refreshRequired) {
          checkout.current = false;
          load(initial, true);
        }
      }, message => showToast(`分支操作失败：${message}`));
    } finally {
      checkout.current = false;
      setSwitching(null);
    }
  }

  return {
    data, page, loading, error, filter, setFilter, filtering, switching, busy, switchTo,
    remoteOpen: shown.remoteOffset !== undefined, toggleRemote,
    refresh: () => load(requested.current, true),
    goLocal: (localOffset: number) => load({ ...shown, localOffset }),
    goRemote: (remoteOffset: number) => load({ ...shown, remoteOffset })
  };
}
