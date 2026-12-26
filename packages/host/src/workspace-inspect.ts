import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  WorkspaceFileEntry,
  WorkspaceFileReadResult,
  WorkspaceGitBranchesResult,
  WorkspaceGitBranchItem,
  WorkspaceGitChange,
  WorkspaceGitChangesResult,
  WorkspaceGitCommitItem
} from '@pi-go/protocol';

const MAX_READ_BYTES = 128 * 1024;
const MAX_DIFF_CHARS = 32_000;
const SKIP_DIRS = new Set(['.git']);

function confinePath(workspaceRoot: string, subPath?: string): { absPath: string; relPath: string } {
  const root = path.resolve(workspaceRoot);
  const cleaned = (subPath || '').replace(/^\/+/, '');
  const target = path.resolve(root, cleaned);
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Path escapes workspace root');
  }
  return { absPath: target, relPath: rel === '' ? '' : rel.split(path.sep).join('/') };
}

export function listWorkspaceFiles(
  workspaceRoot: string,
  subPath?: string
): { path: string; relativePath: string; entries: WorkspaceFileEntry[] } {
  const { absPath, relPath } = confinePath(workspaceRoot, subPath);
  if (!fs.existsSync(absPath)) {
    return { path: absPath, relativePath: relPath, entries: [] };
  }
  const dirents = fs.readdirSync(absPath, { withFileTypes: true });
  const entries: WorkspaceFileEntry[] = [];
  for (const d of dirents) {
    if (SKIP_DIRS.has(d.name)) continue;
    const childAbs = path.join(absPath, d.name);
    const childRel = relPath ? `${relPath}/${d.name}` : d.name;
    let size: number | undefined;
    let mtime: string | undefined;
    try {
      const st = fs.statSync(childAbs);
      if (!d.isDirectory()) size = st.size;
      mtime = st.mtime.toISOString();
    } catch {
      // ignore broken symlinks
    }
    entries.push({
      name: d.name,
      relativePath: childRel,
      isDir: d.isDirectory(),
      ...(size !== undefined ? { size } : {}),
      ...(mtime ? { mtime } : {})
    });
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return { path: absPath, relativePath: relPath, entries };
}

export function readWorkspaceFile(workspaceRoot: string, relativePath: string): WorkspaceFileReadResult {
  const { absPath, relPath } = confinePath(workspaceRoot, relativePath);
  const st = fs.statSync(absPath);
  if (st.isDirectory()) {
    throw new Error('Cannot read directory as file');
  }
  const toRead = Math.min(st.size, MAX_READ_BYTES);
  const fd = fs.openSync(absPath, 'r');
  const buf = Buffer.alloc(toRead);
  try {
    fs.readSync(fd, buf, 0, toRead, 0);
  } finally {
    fs.closeSync(fd);
  }
  // Heuristic binary check (null byte in first 4KB)
  const checkLen = Math.min(buf.length, 4096);
  let binary = false;
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) {
      binary = true;
      break;
    }
  }
  if (binary) {
    return {
      relativePath: relPath,
      content: '',
      truncated: false,
      binary: true,
      size: st.size,
      lineCount: 0
    };
  }
  const content = buf.toString('utf8');
  return {
    relativePath: relPath,
    content,
    truncated: st.size > MAX_READ_BYTES,
    binary: false,
    size: st.size,
    lineCount: content ? content.split('\n').length : 0
  };
}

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

export function getWorkspaceGitChanges(workspaceRoot: string): WorkspaceGitChangesResult {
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
        const readRes = readWorkspaceFile(cwd, filePath);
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

function parseTrackCounts(track: string): { ahead?: number; behind?: number } {
  const aheadMatch = track.match(/ahead\s+(\d+)/);
  const behindMatch = track.match(/behind\s+(\d+)/);
  return {
    ...(aheadMatch ? { ahead: Number(aheadMatch[1]) } : {}),
    ...(behindMatch ? { behind: Number(behindMatch[1]) } : {})
  };
}

export function getWorkspaceGitBranches(workspaceRoot: string): WorkspaceGitBranchesResult {
  const cwd = path.resolve(workspaceRoot);
  const inside = runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (!inside || inside.trim() !== 'true') {
    return { isGitRepo: false, currentBranch: '', local: [], remote: [], recentCommits: [] };
  }

  const headRef = (runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) || '').trim();
  const detached = headRef === 'HEAD' || headRef === '';
  const currentBranch = detached
    ? (runGit(cwd, ['rev-parse', '--short', 'HEAD']) || '').trim() || 'HEAD'
    : headRef;

  const SEP = '\u001f';
  const localRaw =
    runGit(cwd, [
      'branch',
      '--sort=-committerdate',
      `--format=%(HEAD)${SEP}%(refname:short)${SEP}%(upstream:short)${SEP}%(upstream:track)${SEP}%(objectname:short)${SEP}%(subject)${SEP}%(committerdate:relative)`
    ]) || '';

  const local: WorkspaceGitBranchItem[] = [];
  for (const line of localRaw.split('\n')) {
    if (!line.trim()) continue;
    const [headMark, name, upstream, track, hash, subject, relDate] = line.split(SEP);
    if (!name) continue;
    const counts = parseTrackCounts(track || '');
    local.push({
      name: name.trim(),
      current: headMark === '*',
      ...(upstream?.trim() ? { upstream: upstream.trim() } : {}),
      ...counts,
      lastCommitHash: (hash || '').trim(),
      lastCommitSubject: (subject || '').trim(),
      lastCommitDate: (relDate || '').trim()
    });
  }
  local.sort((a, b) => Number(b.current) - Number(a.current));

  const remoteRaw =
    runGit(cwd, [
      'branch',
      '-r',
      '--sort=-committerdate',
      `--format=%(refname:short)${SEP}%(objectname:short)${SEP}%(subject)${SEP}%(committerdate:relative)`
    ]) || '';

  const remote: WorkspaceGitBranchItem[] = [];
  for (const line of remoteRaw.split('\n')) {
    if (!line.trim()) continue;
    const [name, hash, subject, relDate] = line.split(SEP);
    if (!name || name.endsWith('/HEAD') || name.includes(' -> ')) continue;
    remote.push({
      name: name.trim(),
      current: false,
      lastCommitHash: (hash || '').trim(),
      lastCommitSubject: (subject || '').trim(),
      lastCommitDate: (relDate || '').trim(),
      isRemote: true
    });
  }

  const logRaw =
    runGit(cwd, [
      'log',
      '-n',
      '12',
      `--format=%H${SEP}%h${SEP}%s${SEP}%an${SEP}%cr`
    ]) || '';

  const recentCommits: WorkspaceGitCommitItem[] = [];
  for (const line of logRaw.split('\n')) {
    if (!line.trim()) continue;
    const [hash, shortHash, subject, author, relativeDate] = line.split(SEP);
    if (!hash) continue;
    recentCommits.push({
      hash: hash.trim(),
      shortHash: (shortHash || hash.slice(0, 7)).trim(),
      subject: (subject || '').trim(),
      author: (author || '').trim(),
      relativeDate: (relativeDate || '').trim()
    });
  }

  return {
    isGitRepo: true,
    currentBranch,
    ...(detached ? { detached: true } : {}),
    local,
    remote: remote.slice(0, 40),
    recentCommits
  };
}

export function checkoutWorkspaceGitBranch(
  workspaceRoot: string,
  branch: string,
  create = false
): WorkspaceGitBranchesResult {
  const cwd = path.resolve(workspaceRoot);
  const clean = branch.trim();
  if (!clean || clean.startsWith('-') || /\s|\.\.|[\x00-\x1f~^:?*[\]\\]/.test(clean)) {
    throw new Error(`无效的分支名：${branch}`);
  }
  const args = create ? ['checkout', '-b', clean] : ['checkout', clean];
  try {
    execFileSync('git', args, {
      windowsHide: true,
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (err) {
    const stderr =
      err && typeof err === 'object' && 'stderr' in err && err.stderr
        ? String(err.stderr).trim()
        : err instanceof Error
          ? err.message
          : String(err);
    throw new Error(stderr || `切换分支失败：${clean}`);
  }
  return getWorkspaceGitBranches(cwd);
}
