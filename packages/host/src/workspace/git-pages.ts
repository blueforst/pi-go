import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { WORKSPACE_GIT_PAGE_SIZE as PAGE, type WorkspaceGitOptions } from '@pi-go/protocol';
import { GitCommand } from './git-command.js';
import { GIT_INDEX_BUDGET, GitPageIndex, matchesPath, pageOffset, pathQuery } from './git-page-index.js';
import { pathBatches, readStatus, type Change } from './git-status.js';

const MAX_SNAPSHOTS = 4;

interface Listing {
  branch: string;
  oid: string;
  totalFiles: number;
}

interface Page extends Listing {
  git: GitCommand;
  selected: Change[];
  matchedFiles: number;
  offset: number;
  snapshotId?: string;
}

interface Snapshot extends Listing {
  root: string;
  cwd: string;
  prefix: string;
  rows: GitPageIndex;
}

interface PendingScan {
  first: Promise<Page | null>;
  pages: Map<string, Promise<Page | null>>;
  previous?: string;
}

function matchesFile(change: Change, options: WorkspaceGitOptions) {
  return change.path === options.file && (options.fileStatus === undefined || change.status === options.fileStatus);
}

// Keep the requested page (or the last one if the listing shrinks) even if
// the index exceeds our cache budget. No need to retain the raw Git stream.
async function scan(
  root: string, offset: number, options: WorkspaceGitOptions = {}, retain?: (index: Snapshot) => string
): Promise<Page | null> {
  const location = await new GitCommand(root).statusLocation();
  if (!location) return null;
  const { git, prefix } = location;
  const query = pathQuery(options.query);
  const rows = retain && new GitPageIndex();
  let totalFiles = 0;
  let matchedFiles = 0;
  let selected: Change[] = [];
  const head = await readStatus(git, prefix, [], change => {
    totalFiles++;
    rows?.add(change);
    if (!matchesPath(change, query)) return;
    if (options.file !== undefined) {
      if (matchesFile(change, options)) selected.push(change);
    } else if (matchedFiles < offset + PAGE) {
      if (matchedFiles % PAGE === 0) selected = [];
      selected.push(change);
    }
    matchedFiles++;
  });
  const listing = { ...head, totalFiles };
  const snapshotId = rows?.finish() ? retain?.({ ...listing, root, cwd: git.cwd, prefix, rows }) : undefined;
  return { ...listing, git, selected, matchedFiles, offset: pageOffset(offset, matchedFiles), snapshotId };
}

// A snapshot authorizes only names on the page the user saw. Re-check these
// literal paths before reading contents, even for a very recent snapshot.
async function fromSnapshot(index: Snapshot, snapshotId: string, offset: number, options: WorkspaceGitOptions): Promise<Page | null> {
  const { cwd, prefix, branch, oid, totalFiles } = index;
  const git = new GitCommand(cwd);
  const page = await index.rows.page(pathQuery(options.query), offset);
  const selected = options.file === undefined ? page.changes : page.changes.filter(change => matchesFile(change, options));
  const result = { git, branch, oid, totalFiles, selected, offset: page.offset, matchedFiles: page.matchedFiles, snapshotId };
  if (options.summaryOnly && options.deferCounts) return result;

  const key = (change: Change) => JSON.stringify([change.path, change.originalPath, change.status]);
  const missing = new Set(selected.map(key));
  for (const paths of pathBatches(selected)) {
    const head = await readStatus(git, prefix, paths, change => missing.delete(key(change)));
    if (head.oid !== oid || head.branch !== branch) return null;
  }
  if (!missing.size) return result;
  return options.file === undefined ? null : { ...result, selected: [] };
}

/** Owned by the daemon. Only an explicit token can reuse a completed scan.
 * Concurrent opens can share a scan. Refresh always requests a new listing. */
export class GitChangeCache {
  private readonly snapshots = new Map<string, { index: Snapshot; timer: NodeJS.Timeout; previous?: string }>();
  private readonly pending = new Map<string, PendingScan>();
  private bytes = 0;

  constructor(private readonly ttlMs = 90_000) {}

  private remove(id: string) {
    const entry = this.snapshots.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.bytes -= entry.index.rows.bytes;
    this.snapshots.delete(id);
  }

  clear() {
    this.pending.clear();
    for (const id of this.snapshots.keys()) this.remove(id);
  }

  private retain(index: Snapshot, previous?: string) {
    for (const id of this.snapshots.keys()) {
      if (this.snapshots.size < MAX_SNAPSHOTS && this.bytes + index.rows.bytes <= GIT_INDEX_BUDGET) break;
      this.remove(id);
    }
    const id = randomUUID();
    const timer = setTimeout(() => this.remove(id), this.ttlMs).unref();
    this.snapshots.set(id, { index, timer, previous });
    this.bytes += index.rows.bytes;
    return id;
  }

  async load(root: string, options: WorkspaceGitOptions) {
    root = path.resolve(root);
    const offset = pageOffset(options.offset);
    let id = options.snapshotId;
    // A panel can remain open past expiry. Refresh once on its first patch
    // and let subsequent expansions reuse that replacement until a new list.
    if (id && !this.snapshots.has(id)) {
      const replacement = [...this.snapshots].find(([, s]) => s.previous === id && s.index.root === root);
      if (replacement) id = replacement[0];
    }
    const entry = id && this.snapshots.get(id);
    if (id && entry && entry.index.root === root) {
      const hit = await fromSnapshot(entry.index, id, offset, options);
      if (hit) return hit;
      this.remove(id);
    }
    if (options.file !== undefined) {
      if (!id) return scan(root, offset, options);
      const page = await this.fresh(root, offset, options.query, options.snapshotId);
      return page && { ...page, selected: page.selected.filter(change => matchesFile(change, options)) };
    }
    if (!options.summaryOnly) return scan(root, offset, options);
    return this.fresh(root, offset, options.query);
  }

  private async fresh(root: string, offset: number, query?: string, previous?: string): Promise<Page | null> {
    const key = JSON.stringify([offset, pathQuery(query)]);
    const replaces = typeof previous === 'string' && previous.length === 36 ? previous : undefined;
    const active = this.pending.get(root);
    if (active) {
      active.previous ??= replaces;
      const same = active.pages.get(key);
      if (same) return same;
      // Git reports the same stream for every page and filter. Reuse the
      // index being built, but never keep a finished scan as a fresh result.
      const page = active.first.then(result => {
        if (!result?.totalFiles) return result;
        const id = result.snapshotId;
        const entry = id && this.snapshots.get(id);
        if (id && entry) return fromSnapshot(entry.index, id, offset, { query, summaryOnly: true, deferCounts: true });
        // An oversized or invalidated index can't supply another page. Stream
        // just that selection without building another discarded index.
        return scan(root, offset, { query });
      });
      active.pages.set(key, page);
      return page;
    }
    const first: Promise<Page | null> = scan(root, offset, { query }, index => {
      const pending = this.pending.get(root);
      return pending?.first === first ? this.retain(index, pending.previous) : '';
    });
    this.pending.set(root, { first, pages: new Map([[key, first]]), previous: replaces });
    try {
      return await first;
    } finally {
      if (this.pending.get(root)?.first === first) this.pending.delete(root);
    }
  }
}

export function gitPage(root: string, options: WorkspaceGitOptions, cache?: GitChangeCache) {
  return cache ? cache.load(root, options) : scan(root, pageOffset(options.offset), options);
}
