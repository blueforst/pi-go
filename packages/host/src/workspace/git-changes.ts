import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { WorkspaceGitChange, WorkspaceGitChangesResult, WorkspaceGitOptions } from '@pi-go/protocol';
import { mapBatches } from './batches.js';
import { readWorkspaceFile } from './files.js';
import { gitPage, type GitChangeCache } from './git-pages.js';
import { changeCounts, changePaths, parseNumstat, pathBatches, type Counts } from './git-status.js';

export { GitChangeCache } from './git-pages.js';

const MAX_DIFF_CHARS = 32_000;
const diff = ['diff', '--relative', '--no-ext-diff', '--no-textconv', '--find-renames', '--no-color'];

function preview(file: WorkspaceGitChange, patch: string) {
  file.diff = patch.slice(0, MAX_DIFF_CHARS).replace(/[\ud800-\udbff]$/, '');
  if (patch.length > file.diff.length) file.diffTruncated = true;
}

async function untracked(cwd: string, file: WorkspaceGitChange) {
  try {
    // A link in the index represents the link, never the target's contents.
    if (!(await fs.lstat(path.join(cwd, file.path))).isFile()) {
      file.diffWarning = '链接、子仓库或特殊文件不支持文本预览';
      return;
    }
    const read = await readWorkspaceFile(cwd, file.path);
    if (read.binary) return;
    const lines = read.content ? read.content.split('\n') : [];
    if (lines.at(-1) === '') lines.pop();
    file.added = lines.length;
    if (read.truncated) file.countsPartial = true;
    if (file.diffDeferred || !lines.length) return;
    const shown = lines.slice(0, 120);
    preview(file, ['--- /dev/null', '+++ b/' + file.path, `@@ -0,0 +1,${shown.length} @@`,
      ...shown.map(line => '+' + line)].join('\n'));
    if (read.truncated || shown.length < lines.length) file.diffTruncated = true;
  } catch {
    file.diffWarning = '文件已变化或不可读，请刷新后重试';
  }
}

export async function getWorkspaceGitChanges(
  workspaceRoot: string, options: WorkspaceGitOptions = {}, cache?: GitChangeCache
): Promise<WorkspaceGitChangesResult> {
  const page = await gitPage(workspaceRoot, options, cache);
  if (!page) return { isGitRepo: false, branch: '', files: [] };
  const { git, selected, oid, branch, offset, totalFiles, snapshotId } = page;
  const result = { isGitRepo: true, branch, offset, totalFiles, ...(snapshotId && { snapshotId }) };
  if (options.summaryOnly && options.deferCounts) {
    const files = selected.map(change => ({ ...change, diff: '', diffDeferred: true, added: 0, deleted: 0 }));
    return { ...result, files, countsDeferred: true };
  }

  const tracked = selected.filter(change => change.status !== '?');
  // An unborn branch has no HEAD. Ask Git for its empty tree without writing
  // an object or assuming a particular repository object format.
  const base = oid || (tracked.length ? (await git.run(['hash-object', '-t', 'tree', '--stdin'])).trim() : '');
  const stats = new Map<string, Counts>();
  if (options.summaryOnly) {
    for (const paths of pathBatches(tracked)) {
      const raw = await git.run([...diff, '--numstat', '-z', base, '--', ...paths]);
      for (const [name, counts] of parseNumstat(raw)) stats.set(name, counts);
    }
  }
  const files = await mapBatches(selected, 3, async change => {
    const file: WorkspaceGitChange = {
      ...change, diff: '', added: 0, deleted: 0, ...(options.summaryOnly ? { diffDeferred: true } : {})
    };
    if (change.status === '?') {
      await untracked(git.cwd, file);
    } else if (file.diffDeferred) {
      Object.assign(file, changeCounts(change, stats));
    } else {
      // The extra NUL separates the complete --numstat records from the
      // patch. Compute both in one Git process, including truncated previews.
      const raw = await git.run([...diff, '--numstat', '-z', '--patch', base, '--', ...changePaths(change)], { preview: true });
      const boundary = raw.indexOf('\0\0');
      Object.assign(file, changeCounts(change, parseNumstat(boundary < 0 ? raw : raw.slice(0, boundary))));
      if (boundary >= 0) preview(file, raw.slice(boundary + 2));
      if (!file.diff) file.diffWarning = '与提交版本没有文本差异，请检查暂存区是否有单独的改动';
    }
    return file;
  });
  return { ...result, files };
}
