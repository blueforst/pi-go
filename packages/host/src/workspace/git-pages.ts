import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { WORKSPACE_GIT_PAGE_SIZE as PAGE, type WorkspaceGitOptions } from '@pi-go/protocol';
import { GitCommand } from './git-command.js';
import { pathBatches, readStatus, type Change } from './git-status.js';

const MAX_BYTES = 24 * 1024 * 1024;
const MAX_SNAPSHOTS = 4;

interface Listing {
  branch: string;
  oid: string;
  totalFiles: number;
}

interface Page extends Listing {
  git: GitCommand;
  selected: Change[];
  offset: number;
  snapshotId?: string;
}

interface Snapshot extends Listing {
  root: string;
  cwd: string;
  prefix: string;
  pages: Buffer[];
  bytes: number;
}

function pageOffset(offset = 0, total = Infinity) {
  return Math.max(0, Math.floor(Math.min(Number(offset) || 0, total - 1) / PAGE) * PAGE);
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
  let totalFiles = 0;
  let selected: Change[] = [];
  let current: Change[] = [];
  let pages: Buffer[] = [];
  let bytes = 0;
  function save() {
    if (!retain || !current.length || bytes > MAX_BYTES) return;
    const data = Buffer.from(JSON.stringify(current));
    bytes += data.length;
    if (bytes <= MAX_BYTES) pages.push(data);
    else pages = [];
  }
  const head = await readStatus(git, prefix, [], change => {
    if (options.file !== undefined) {
      if (matchesFile(change, options)) selected.push(change);
    } else {
      if (totalFiles % PAGE === 0) {
        save();
        current = [];
        if (totalFiles <= offset) selected = current;
      }
      current.push(change);
    }
    totalFiles++;
  });
  save();
  const listing = { ...head, totalFiles };
  const snapshotId = bytes <= MAX_BYTES && pages.length
    ? retain?.({ ...listing, root, cwd: git.cwd, prefix, pages, bytes }) : undefined;
  return { ...listing, git, selected, offset: pageOffset(offset, totalFiles), snapshotId };
}

// A snapshot authorizes only names on the page the user saw. Re-check these
// literal paths before reading contents, even for a very recent snapshot.
async function fromSnapshot(index: Snapshot, snapshotId: string, offset: number, options: WorkspaceGitOptions): Promise<Page | null> {
  const { cwd, prefix, branch, oid, totalFiles } = index;
  const git = new GitCommand(cwd);
  offset = pageOffset(offset, totalFiles);
  const page: Change[] = JSON.parse(index.pages[offset / PAGE]!.toString());
  const selected = options.file === undefined ? page : page.filter(change => matchesFile(change, options));
  const result = { git, branch, oid, totalFiles, selected, offset, snapshotId };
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
  private readonly pending = new Map<string, Promise<Page | null>>();
  private bytes = 0;

  constructor(private readonly ttlMs = 90_000) {}

  private remove(id: string) {
    const entry = this.snapshots.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.bytes -= entry.index.bytes;
    this.snapshots.delete(id);
  }

  clear() {
    this.pending.clear();
    for (const id of this.snapshots.keys()) this.remove(id);
  }

  private retain(index: Snapshot, previous?: string) {
    for (const id of this.snapshots.keys()) {
      if (this.snapshots.size < MAX_SNAPSHOTS && this.bytes + index.bytes <= MAX_BYTES) break;
      this.remove(id);
    }
    const id = randomUUID();
    const timer = setTimeout(() => this.remove(id), this.ttlMs).unref();
    this.snapshots.set(id, { index, timer, previous });
    this.bytes += index.bytes;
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
      const page = await this.fresh(root, offset, options.snapshotId);
      return page && { ...page, selected: page.selected.filter(change => matchesFile(change, options)) };
    }
    if (!options.summaryOnly) return scan(root, offset);
    return this.fresh(root, offset);
  }

  private async fresh(root: string, offset: number, previous?: string): Promise<Page | null> {
    const key = JSON.stringify([root, offset]);
    const pending = this.pending.get(key);
    if (pending) return pending;
    const request = scan(root, offset, undefined, index => this.pending.get(key) === request
      ? this.retain(index, typeof previous === 'string' && previous.length === 36 ? previous : undefined) : '');
    this.pending.set(key, request);
    try {
      return await request;
    } finally {
      if (this.pending.get(key) === request) this.pending.delete(key);
    }
  }
}

export function gitPage(root: string, options: WorkspaceGitOptions, cache?: GitChangeCache) {
  return cache ? cache.load(root, options) : scan(root, pageOffset(options.offset), options);
}
