import { setImmediate } from 'node:timers/promises';
import type { WorkspaceGitBranchItem as Branch } from '@pi-go/protocol';
import type { GitCommand } from './git-command.js';

interface Commit {
  date: number;
  lastCommitHash: string;
  lastCommitSubject: string;
  lastCommitDate: string;
}

interface Ref {
  name: string;
  current: boolean;
  isRemote: boolean;
  id: string;
}

async function trackedBranches(git: GitCommand) {
  const keys = await git.run(['config', '--null', '--name-only', '--get-regexp', '^branch\\..*\\.merge$'], { allowEmpty: true });
  return new Set(keys.split('\0').filter(Boolean).map(key => key.slice('branch.'.length, -'.merge'.length)));
}

// Sorting by date in for-each-ref reads the same loose commit once for every
// ref pointing at it. In a Windows checkout this can take many seconds.
// Read each tip once, in bulk. Fall back to streaming for oversized repos or
// a ref that moved between the two Git invocations.
export async function readBranchTips(git: GitCommand, head: string, add: (row: Branch) => void) {
  let remaining = 12 * 1024 * 1024;
  const refs: Ref[] = [];
  const tips = new Map<string, Commit>();
  await git.records(['for-each-ref', '--sort=refname', '--format=%(refname)%00%(objectname)%00%(symref)',
    'refs/heads/', 'refs/remotes/'], '\n', row => {
    if (remaining < 0) return;
    const [ref, id, symbolic] = row.split('\0');
    if (!ref || !id || symbolic) return;
    const isRemote = ref.startsWith('refs/remotes/');
    if (isRemote && ref.endsWith('/HEAD')) return;
    remaining -= row.length * 2 + 128;
    refs.push({ name: ref.replace(/^refs\/(heads|remotes)\//, ''), current: ref === head, isRemote, id });
  });
  if (remaining < 0) return false;
  if (!refs.length) return true;
  const [tracked] = await Promise.all([
    trackedBranches(git),
    git.records(['log', '--no-walk=unsorted', '--no-show-signature', '--no-notes', '--no-decorate',
      '--format=%H%x00%h%x00%ct%x00%cr%x00%s', '--branches', '--remotes'], '\n', row => {
      if (remaining < 0) return;
      const [id, short, date, relative, subject] = row.split('\0');
      if (!id || !short || !date) return;
      remaining -= row.length * 2 + 196;
      tips.set(id, { date: Number(date), lastCommitHash: short, lastCommitDate: relative ?? '', lastCommitSubject: subject ?? '' });
    })
  ]);
  if (remaining < 0 || refs.some(ref => !tips.has(ref.id))) return false;

  // Stable sort preserves Git's bytewise refname order on ties.
  refs.sort((a, b) => Number(b.current) - Number(a.current) || tips.get(b.id)!.date - tips.get(a.id)!.date);
  let started = performance.now();
  for (const { name, current, isRemote, id } of refs) {
    const { lastCommitHash, lastCommitDate, lastCommitSubject } = tips.get(id)!;
    add({
      name, current, lastCommitHash, lastCommitDate, lastCommitSubject,
      ...(isRemote ? { isRemote: true } : tracked.has(name) ? { upstream: '' } : {})
    });
    if (performance.now() - started >= 4) {
      await setImmediate();
      started = performance.now();
    }
  }
  return true;
}
