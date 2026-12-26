import type { WorkspaceFileListing } from '@pi-go/protocol';

/** Older Hosts send the full listing. Apply the same search and page limit locally. */
export function directoryPage<T extends { name: string }>(
  entries: T[], data: Pick<WorkspaceFileListing, 'totalEntries' | 'offset'> | undefined,
  filter: string, requested: number, limit: number
) {
  if (data?.totalEntries !== undefined) {
    return { items: entries, offset: data.offset ?? requested, total: data.totalEntries };
  }
  const query = filter.trim().toLowerCase();
  const matches = query ? entries.filter(e => e.name.toLowerCase().includes(query)) : entries;
  const last = Math.max(0, Math.floor((matches.length - 1) / limit) * limit);
  const offset = Math.min(requested, last);
  return { items: matches.slice(offset, offset + limit), offset, total: matches.length };
}
