import path from 'node:path';
import {
  WORKSPACE_BRANCH_PAGE_SIZE as PAGE,
  type WorkspaceGitBranchItem as Branch, type WorkspaceGitBranchPage as Request,
  type WorkspaceGitBranchesResult as Result
} from '@pi-go/protocol';
import { GitPageIndex, pageOffset } from './git-page-index.js';
import type { GitReads } from './git-command.js';
import { GitSnapshots } from './git-snapshots.js';

const INDEX_BYTES = 12 * 1024 * 1024;
type Summary = Omit<Result, 'local' | 'remote' | 'page'>;
type Index = GitPageIndex<Branch>;
interface Page {
  items: Branch[];
  total: number;
  offset: number;
}
interface Snapshot {
  root: string;
  summary: Summary;
  local: Index;
  remote: Index;
}
export type RetainBranches = (snapshot: Snapshot) => string;
type Scan = (root: string, page: Request, retain?: RetainBranches) => Promise<Result>;

function queryOf(page?: Request) {
  const query = page?.query ?? '';
  if (typeof query !== 'string' || query.length > 512) throw new Error('分支筛选内容过长');
  return query.trim().toLowerCase();
}

function matches(row: Branch, query: string) {
  return !query || row.name.toLowerCase().includes(query) || row.lastCommitSubject.toLowerCase().includes(query);
}

function offsetOf(offset?: number, total?: number) {
  return pageOffset(offset, total, PAGE);
}

// Keep only the requested rows as Git streams them, even if the full
// listing is too big to keep for subsequent page requests.
function selection(requested: number | undefined, query: string, retain: boolean) {
  const index = retain ? new GitPageIndex(matches, PAGE, INDEX_BYTES) : undefined;
  const offset = offsetOf(requested);
  const items: Branch[] = [];
  let total = 0;
  return {
    index,
    add(row: Branch) {
      index?.add(row);
      if (!matches(row, query)) return;
      if (requested !== undefined && total < offset + PAGE) {
        if (total % PAGE === 0) items.length = 0;
        items.push(row);
      }
      total++;
    },
    result() {
      return { items, total, offset: offsetOf(offset, total) };
    }
  };
}

export function previewText(text: string, limit = 1024) {
  return text.length <= limit ? text : text.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, '') + '…';
}

function preview(branch: Branch): Branch {
  return { ...branch, lastCommitSubject: previewText(branch.lastCommitSubject) };
}

function result(summary: Summary, local: Page, remote: Page, request: Request, snapshotId?: string): Result {
  const visible = request.remoteOffset !== undefined;
  return {
    ...summary, local: local.items.map(preview), remote: visible ? remote.items.map(preview) : [],
    page: {
      localOffset: local.offset, localTotal: local.total, remoteTotal: remote.total,
      ...(visible ? { remoteOffset: remote.offset } : {}),
      ...(snapshotId ? { snapshotId } : {})
    }
  };
}

export function collectBranches(root: string, request: Request, retain?: RetainBranches) {
  const query = queryOf(request);
  const local = selection(request.localOffset ?? 0, query, !!retain);
  const remote = selection(request.remoteOffset, query, !!retain);
  return {
    add(branch: Branch) {
      (branch.isRemote ? remote : local).add(branch);
    },
    finish(summary: Summary) {
      let id: string | undefined;
      if (retain && local.index?.finish() && remote.index?.finish()) {
        id = retain({ root, summary, local: local.index, remote: remote.index });
      }
      return result(summary, local.result(), remote.result(), request, id);
    }
  };
}

export class GitBranchCache {
  private readonly snapshots = new GitSnapshots<Snapshot>(INDEX_BYTES);
  private readonly pending = new Map<string, Promise<Result>>();

  constructor(readonly reads?: GitReads) {}

  clear() {
    this.pending.clear();
    this.snapshots.clear();
  }

  async load(root: string, page: Request, scan: Scan) {
    root = path.resolve(root);
    const query = queryOf(page);
    let cached = this.snapshots.get(root, page.snapshotId);
    if (!cached) {
      const active = this.pending.get(root);
      if (!active) {
        const started: Promise<Result> = scan(root, page, snapshot => {
          if (this.pending.get(root) !== started) return '';
          return this.snapshots.retain(snapshot, snapshot.local.bytes + snapshot.remote.bytes);
        });
        this.pending.set(root, started);
        try {
          return await started;
        } finally {
          if (this.pending.get(root) === started) this.pending.delete(root);
        }
      }
      const first = await active;
      if (!first.isGitRepo) return first;
      cached = this.snapshots.get(root, first.page?.snapshotId);
      if (!cached) return scan(root, page);
    }
    const { index, id } = cached;
    const [local, remote] = await Promise.all([
      index.local.page(query, page.localOffset ?? 0), index.remote.page(query, page.remoteOffset ?? 0)
    ]);
    return result(index.summary, local, remote, page, id);
  }
}
