import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { WorkspaceGitChange, WorkspaceGitChangesResult, WorkspaceGitOptions } from '@pi-go/protocol';
import { mapBatches } from './batches.js';
import { readWorkspaceFile } from './files.js';
import { gitPage, type GitChangeCache } from './git-pages.js';
import { MAX_DIFF_CHARS } from './git-patch-pages.js';
import { changeCounts, changePaths, parseNumstat, pathBatches, type Counts } from './git-status.js';

export { GitChangeCache } from './git-pages.js';

const diff = ['diff', '--relative', '--no-ext-diff', '--no-textconv', '--find-renames', '--no-color'];

function preview(file: WorkspaceGitChange, patch: string) {
  file.diff = patch.slice(0, MAX_DIFF_CHARS).replace(/[\ud800-\udbff]$/, '');
  if (patch.length > file.diff.length) file.diffTruncated = true;
}

async function untracked(cwd: string, file: WorkspaceGitChange, paged: boolean) {
  try {
    // A link in the index represents the link, never the target's contents.
    if (!(await fs.lstat(path.join(cwd, file.path))).isFile()) {
      file.diffWarning = '链接、子仓库或特殊文件不支持文本预览';
      return;
    }
    const read = await readWorkspaceFile(cwd, file.path);
    if (read.binary) return;
    file.added = read.lineCount - Number(read.content.endsWith('\n'));
    if (read.truncated) file.countsPartial = true;
    if (file.diffDeferred || !file.added) return;
    if (paged) {
      const content = read.content.endsWith('\n') ? read.content.slice(0, -1) : read.content;
      file.diff = ['--- /dev/null', '+++ b/' + file.path, `@@ -0,0 +1,${file.added} @@`,
        '+' + content.replaceAll('\n', '\n+')].join('\n');
      if (read.truncated) file.diffTruncated = true;
      return;
    }
    const shown = read.content.split('\n', Math.min(file.added, 120));
    preview(file, ['--- /dev/null', '+++ b/' + file.path, `@@ -0,0 +1,${shown.length} @@`,
      ...shown.map(line => '+' + line)].join('\n'));
    if (read.truncated || shown.length < file.added) file.diffTruncated = true;
  } catch {
    file.diffWarning = '文件已变化或不可读，请刷新后重试';
  }
}

export async function getWorkspaceGitChanges(
  workspaceRoot: string, options: WorkspaceGitOptions = {}, cache?: GitChangeCache
): Promise<WorkspaceGitChangesResult> {
  const mode = options.patchMode;
  if (mode !== undefined && (!options.file || options.summaryOnly || (mode !== 'staged' && mode !== 'unstaged'))) {
    throw new Error('差异范围仅支持单个文件的已暂存或未暂存改动');
  }
  if (options.patchPage !== undefined) {
    if (!options.file || !options.fileStatus || options.summaryOnly) throw new Error('仅支持按单个文件分页查看差异');
    if (options.patchPage !== 'first') {
      if (!cache) throw new Error('文件差异预览已过期，请重新读取');
      return cache.patches.read(workspaceRoot, options);
    }
  }
  const firstPage = options.patchPage === 'first' ? cache?.patches.begin(workspaceRoot, mode) : undefined;
  const page = await gitPage(workspaceRoot, options, cache);
  if (!page) return { isGitRepo: false, branch: '', files: [] };
  const { git, selected, oid, branch, offset, totalFiles, matchedFiles, snapshotId } = page;
  const result = { isGitRepo: true, branch, offset, totalFiles, matchedFiles, ...(snapshotId && { snapshotId }) };
  if ((mode || firstPage) && selected.length !== 1) return { ...result, files: [] };
  if (mode && (selected[0]!.status === '?' || selected[0]!.status === 'U')) {
    return { ...result, files: [] };
  }
  if (options.summaryOnly && options.deferCounts) {
    const files = selected.map(change => ({ ...change, diff: '', diffDeferred: true, added: 0, deleted: 0 }));
    return { ...result, files, countsDeferred: true };
  }

  const tracked = selected.filter(change => change.status !== '?');
  // An unborn branch has no HEAD. Ask Git for its empty tree without writing
  // an object or assuming a particular repository object format.
  const base = oid || (tracked.length && mode !== 'unstaged' ? (await git.run(['hash-object', '-t', 'tree', '--stdin'])).trim() : '');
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
      await untracked(git.cwd, file, !!firstPage);
    } else if (file.diffDeferred) {
      Object.assign(file, changeCounts(change, stats));
    } else {
      // The extra NUL separates the complete --numstat records from the
      // patch. Compute both in one Git process, including truncated previews.
      const revision = mode === 'unstaged' ? [] : mode === 'staged' ? ['--cached', base] : [base];
      // A staged rename is already at its destination in the index.
      const paths = mode === 'unstaged' ? [change.path] : changePaths(change);
      const raw = await git.run([...diff, '--numstat', '-z', '--patch', ...revision, '--', ...paths], {
        onPreviewLimit: () => { file.diffTruncated = true; }
      });
      const boundary = raw.indexOf('\0\0');
      Object.assign(file, changeCounts(change, parseNumstat(boundary < 0 ? raw : raw.slice(0, boundary))));
      if (boundary >= 0) {
        const patch = raw.slice(boundary + 2);
        if (firstPage) file.diff = patch;
        else preview(file, patch);
      }
      if (!file.diff) {
        file.diffWarning = mode === 'staged' ? '暂无已暂存的文本改动'
          : mode === 'unstaged' ? '暂无未暂存的文本改动'
          : change.staging === 'mixed' ? '已暂存与未暂存的改动相互抵消，可分别查看'
          : '与提交版本没有文本差异，请检查暂存区是否有单独的改动';
      }
    }
    return file;
  });
  const response = { ...result, files };
  return firstPage ? firstPage(response) : response;
}
