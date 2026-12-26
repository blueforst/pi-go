import { promises as fs } from 'node:fs';
import path from 'node:path';
import { WORKSPACE_GIT_PAGE_SIZE as PAGE, type WorkspaceGitChange, type WorkspaceGitChangesResult, type WorkspaceGitOptions } from '@pi-go/protocol';
import { mapBatches } from './batches.js';
import { readWorkspaceFile } from './files.js';
import { GitCommand } from './git-command.js';
import { changeCounts, parseNumstat, parseStatus } from './git-status.js';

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
  workspaceRoot: string, options: WorkspaceGitOptions = {}
): Promise<WorkspaceGitChangesResult> {
  const git = new GitCommand(workspaceRoot);
  const inside = await git.run(['rev-parse', '--is-inside-work-tree', '--show-prefix'], { allowNonRepo: true });
  if (!inside.startsWith('true\n')) return { isGitRepo: false, branch: '', files: [] };
  const prefix = inside.slice(5).replace(/\n$/, '');
  const status = await git.run(['status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind', '--untracked-files=all', '--', '.']);
  const { branch, changes, oid } = parseStatus(status, prefix);
  const totalFiles = changes.length;
  const last = Math.max(0, Math.floor((totalFiles - 1) / PAGE)) * PAGE;
  const offset = Math.max(0, Math.min(last, Math.floor((options.offset || 0) / PAGE) * PAGE));
  // Resolve requested paths against this workspace's current status. Never pass
  // an arbitrary name from a remote request as a Git pathspec.
  const selected = options.file !== undefined
    ? changes.filter(change => change.path === options.file) : changes.slice(offset, offset + PAGE);
  const tracked = selected.some(change => change.status !== '?');
  // An unborn branch has no HEAD. Ask Git for its empty tree without writing
  // an object or assuming a particular repository object format.
  const base = oid || (tracked ? (await git.run(['hash-object', '-t', 'tree', '--stdin'])).trim() : '');
  const single = selected.length === 1 ? selected[0] : undefined;
  const scope = single ? (single.originalPath ? [single.originalPath, single.path] : [single.path]) : ['.'];
  const stats = tracked
    ? parseNumstat(await git.run([...diff, '--numstat', '-z', base, '--', ...scope]))
    : new Map<string, { added: number; deleted: number }>();
  const files = await mapBatches(selected, 3, async change => {
    const file: WorkspaceGitChange = {
      ...change, diff: '', added: 0, deleted: 0, ...(options.summaryOnly ? { diffDeferred: true } : {})
    };
    if (change.status === '?') {
      await untracked(git.cwd, file);
    } else {
      Object.assign(file, changeCounts(change, stats));
      if (!file.diffDeferred) {
        const paths = change.originalPath ? [change.originalPath, change.path] : [change.path];
        preview(file, await git.run([...diff, base, '--', ...paths], { preview: true }));
        if (!file.diff) file.diffWarning = '与提交版本没有文本差异，请检查暂存区是否有单独的改动';
      }
    }
    return file;
  });
  return { isGitRepo: true, branch, offset, totalFiles, files };
}
