import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type { WorkspaceGitChange, WorkspaceGitChangesResult } from '@pi-go/protocol';
import { readWorkspaceFile } from './workspace/files.js';
export { readWorkspaceFile, listWorkspaceFiles } from './workspace/files.js';

const MAX_DIFF_CHARS = 32_000;

function runGit(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      windowsHide: true,
      cwd,
      encoding: 'utf8',
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore']
    });
  } catch {
    return null;
  }
}

export async function getWorkspaceGitChanges(workspaceRoot: string): Promise<WorkspaceGitChangesResult> {
  const cwd = path.resolve(workspaceRoot);
  const inside = runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (!inside || inside.trim() !== 'true') {
    return { isGitRepo: false, branch: '', files: [] };
  }

  const branch = (runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) || '').trim() || 'HEAD';
  const porcelain = runGit(cwd, ['status', '--porcelain=v1']) || '';
  const statusLines = porcelain.split('\n').filter((l) => l.length >= 4);
  if (statusLines.length === 0) {
    return { isGitRepo: true, branch, files: [] };
  }

  // Collect numstat from both unstaged and staged diffs
  const numstatMap = new Map<string, { added: number; deleted: number }>();
  for (const args of [['diff', '--numstat'], ['diff', '--cached', '--numstat']]) {
    const out = runGit(cwd, args) || '';
    for (const line of out.split('\n')) {
      const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
      if (!m) continue;
      const p = m[3]!.trim();
      const prev = numstatMap.get(p) ?? { added: 0, deleted: 0 };
      prev.added += m[1] === '-' ? 0 : Number(m[1]);
      prev.deleted += m[2] === '-' ? 0 : Number(m[2]);
      numstatMap.set(p, prev);
    }
  }

  const files: WorkspaceGitChange[] = [];
  for (const rawLine of statusLines.slice(0, 60)) {
    const xy = rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    if (filePath.includes(' -> ')) {
      filePath = filePath.split(' -> ').pop()!.trim();
    }
    filePath = filePath.replace(/^"|"$/g, '');

    let status: WorkspaceGitChange['status'] = 'M';
    if (xy === '??') status = '?';
    else if (xy.includes('A')) status = 'A';
    else if (xy.includes('D')) status = 'D';
    else if (xy.includes('R')) status = 'R';

    let diff = '';
    let added = numstatMap.get(filePath)?.added ?? 0;
    let deleted = numstatMap.get(filePath)?.deleted ?? 0;

    if (status === '?') {
      try {
        const readRes = await readWorkspaceFile(cwd, filePath);
        if (!readRes.binary) {
          const lines = readRes.content.split('\n').slice(0, 120);
          added = readRes.lineCount;
          diff = [`--- /dev/null`, `+++ b/${filePath}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join('\n');
        }
      } catch {
        // skip unreadable untracked file
      }
    } else {
      const headDiff = runGit(cwd, ['diff', 'HEAD', '--', filePath]);
      const rawDiff = headDiff !== null ? headDiff : (runGit(cwd, ['diff', '--', filePath]) || '');
      diff = rawDiff.slice(0, MAX_DIFF_CHARS);
    }

    files.push({ path: filePath, status, added, deleted, diff });
  }

  return { isGitRepo: true, branch, files };
}

export { getWorkspaceGitBranches, checkoutWorkspaceGitBranch } from './workspace/git-branches.js';
