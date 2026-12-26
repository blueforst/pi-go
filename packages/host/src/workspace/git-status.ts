import type { WorkspaceGitChange } from '@pi-go/protocol';
import type { GitCommand } from './git-command.js';

export type Change = Pick<WorkspaceGitChange, 'path' | 'originalPath' | 'status' | 'staging'>;
export type Counts = Pick<WorkspaceGitChange, 'added' | 'deleted'>;

// Porcelain v2 -z has a fixed field count followed by an unquoted filename.
// Only consume the separators before the name. Whitespace is valid in a path.
function pathAfter(record: string, fields: number) {
  let pos = -1;
  for (let i = 0; i < fields; i++) {
    pos = record.indexOf(' ', pos + 1);
    if (pos === -1) throw new Error('无法解析 Git 文件状态');
  }
  return record.slice(pos + 1);
}

export async function readStatus(
  git: GitCommand, prefix: string, paths: string[], emit: (change: Change) => void
) {
  let branch = 'HEAD';
  let oid = '';
  let moved: Change | null | undefined;
  await git.status(paths, row => {
    // A type-2 record consumes one more path, even if the destination
    // falls outside our prefix. The second record may arrive much later.
    if (moved !== undefined) {
      if (moved) {
        if (moved.status === 'R' && row.startsWith(prefix)) moved.originalPath = row.slice(prefix.length);
        emit(moved);
      }
      moved = undefined;
      return;
    }
    if (row.startsWith('# branch.head ')) branch = row.slice('# branch.head '.length);
    if (row.startsWith('# branch.oid ')) oid = row.slice('# branch.oid '.length);
    const kind = row[0];
    const fields = kind === '1' ? 8 : kind === '2' ? 9 : kind === 'u' ? 10 : kind === '?' ? 1 : 0;
    if (!fields) return;
    const xy = row.slice(2, 4);
    const name = pathAfter(row, fields);
    const change: Change | null = name.startsWith(prefix) ? {
      path: name.slice(prefix.length),
      status: kind === '?' ? '?' : kind === 'u' ? 'U' : xy.includes('R') ? 'R'
        : xy.includes('D') ? 'D' : xy.includes('A') || xy.includes('C') ? 'A' : 'M'
    } : null;
    if (change && (kind === '1' || kind === '2') && xy[0] !== '.') {
      change.staging = xy[1] === '.' ? 'staged' : 'mixed';
    }
    if (kind === '2') moved = change;
    else if (change) emit(change);
  });
  if (moved !== undefined) throw new Error('Git 重命名记录不完整');
  if (branch === '(detached)') branch = oid.slice(0, 7) || 'HEAD';
  return { branch, oid: oid === '(initial)' ? '' : oid };
}

export function changePaths(change: Change) {
  return change.originalPath ? [change.originalPath, change.path] : [change.path];
}

// Keep Git's command line below the Windows limit, including escaping and
// quoting, without separating the two sides of a rename.
export function* pathBatches(changes: Change[]) {
  let paths: string[] = [];
  let length = 0;
  for (const change of changes) {
    const names = changePaths(change);
    const size = names.reduce((n, name) => n + name.length + 3, 0);
    if (paths.length && length + size > 14_000) {
      yield paths;
      paths = [];
      length = 0;
    }
    paths.push(...names);
    length += size;
  }
  if (paths.length) yield paths;
}

export function parseNumstat(raw: string) {
  const result = new Map<string, Counts>();
  const records = raw.split('\0');
  for (let i = 0; i < records.length; i++) {
    const row = records[i]!;
    if (!row) continue;
    const first = row.indexOf('\t');
    const second = row.indexOf('\t', first + 1);
    if (first < 1 || second < 0) throw new Error('无法解析 Git 改动行数');
    let name = row.slice(second + 1);
    if (!name) {
      // A detected rename has two extra NUL-terminated fields (old, new).
      i += 2;
      name = records[i]!;
    }
    result.set(name, { added: Number(row.slice(0, first)) || 0, deleted: Number(row.slice(first + 1, second)) || 0 });
  }
  return result;
}

export function changeCounts(change: Change, stats: Map<string, Counts>): Counts {
  const current = stats.get(change.path);
  // Rewriting most of a moved file can turn a rename into delete + add in
  // the net diff, while the index still identifies the original name.
  const prior = change.originalPath ? stats.get(change.originalPath) : undefined;
  return {
    added: (current?.added ?? 0) + (prior?.added ?? 0),
    deleted: (current?.deleted ?? 0) + (prior?.deleted ?? 0)
  };
}
