import { useEffect, useState } from 'react';
import type { HostDirectoryListing } from '@pi-go/protocol';
import { directoryPage } from '../../lib/directoryPage';
import { useAppFields } from '../../store/useAppFields';

const limit = 60;
type View = { path: string; filter: string; offset: number; snapshotId?: string; debounce: boolean };
type Listing = { view: View; data?: HostDirectoryListing; error?: string };

function initial(path: string): View {
  return { path, filter: '', offset: 0, debounce: true };
}

export function usePickerDirectories(connected: boolean, initialPath: string) {
  const { listHostDirectory } = useAppFields('listHostDirectory');
  const [view, setView] = useState(() => initial(initialPath));
  const [listing, setListing] = useState<Listing>();
  const previous = connected && listing?.view.path === view.path ? listing : undefined;
  const legacy = !!previous?.data && previous.data.totalEntries === undefined;
  const result = legacy || previous?.view === view ? previous : undefined;
  const path = previous?.data?.path || view.path;
  const loading = Boolean(connected && view.path.trim() && !result);

  useEffect(() => {
    if (!connected || !view.path.trim()) {
      setListing(undefined);
      return;
    }
    if (legacy) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const data = await listHostDirectory(view.path.trim(), {
          limit, offset: view.offset, query: view.filter || undefined, snapshotId: view.snapshotId
        });
        if (!cancelled && data) setListing({ view, data });
      } catch (error) {
        if (!cancelled) setListing({ view, error: error instanceof Error ? error.message : '无法读取该目录' });
      }
    }, view.debounce ? 120 : 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [connected, view, legacy, listHostDirectory]);

  const page = directoryPage(result?.data?.directories ?? [], result?.data, view.filter, view.offset, limit);
  const snapshotId = previous?.data ? previous.data.snapshotId : view.snapshotId;
  const count = previous?.data?.totalEntries ?? previous?.data?.directories.length ?? 0;
  return {
    ...page, limit, path, loading, filter: view.filter, query: view.path,
    error: connected ? result?.error : '等待宿主机连接…',
    parent: previous?.data?.parent !== path ? previous?.data?.parent : undefined,
    ready: Boolean(result?.data?.path),
    searchable: Boolean(view.filter || snapshotId || count > limit),
    open(path: string) { setListing(undefined); setView(initial(path)); },
    refresh() { setListing(undefined); setView({ ...view, debounce: false, snapshotId: undefined }); },
    search(filter: string) { setView({ ...view, filter, offset: 0, snapshotId, debounce: true }); },
    goToPage(offset: number) { setView({ ...view, offset, snapshotId, debounce: false }); }
  };
}
