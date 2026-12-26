import type { WorkspaceGitBranchItem, WorkspaceGitBranchesResult, WorkspaceGitCommitItem } from '@pi-go/protocol';
import { GitCommand } from './git-command.js';

function tracking(value: string) {
  const ahead = value.match(/ahead\s+(\d+)/);
  const behind = value.match(/behind\s+(\d+)/);
  return {
    ...(ahead ? { ahead: Number(ahead[1]) } : {}),
    ...(behind ? { behind: Number(behind[1]) } : {})
  };
}

async function branches(git: GitCommand): Promise<WorkspaceGitBranchesResult> {
  const head = (await git.run(['symbolic-ref', '--quiet', 'HEAD'], { allowEmpty: true })).trim();
  const hash = (await git.run(['rev-parse', '--verify', '--quiet', '--short', 'HEAD'], { allowEmpty: true })).trim();
  const currentBranch = head.replace(/^refs\/heads\//, '') || hash || 'HEAD';
  const format = ['refname', 'upstream:short', 'upstream:track', 'objectname:short', 'subject', 'committerdate:relative', 'symref']
    .map(field => '%(' + field + ')').join('%00');
  const raw = await git.run(['for-each-ref', '--sort=-committerdate', '--format=' + format, 'refs/heads/', 'refs/remotes/']);
  const local: WorkspaceGitBranchItem[] = [];
  const remote: WorkspaceGitBranchItem[] = [];
  for (const row of raw.split('\n')) {
    const [ref, upstream, track, lastCommitHash, lastCommitSubject, lastCommitDate, symbolic] = row.split('\0');
    if (!ref || symbolic) continue;
    const isRemote = ref.startsWith('refs/remotes/');
    const name = ref.replace(/^refs\/(heads|remotes)\//, '');
    if (isRemote && (name.endsWith('/HEAD') || remote.length >= 40)) continue;
    (isRemote ? remote : local).push({
      name, current: ref === head,
      ...(isRemote ? { isRemote: true } : {}),
      ...(upstream ? { upstream } : {}), ...tracking(track ?? ''),
      lastCommitHash: lastCommitHash ?? '',
      lastCommitSubject: lastCommitSubject ?? '',
      lastCommitDate: lastCommitDate ?? ''
    });
  }
  local.sort((a, b) => Number(b.current) - Number(a.current));

  const recentCommits: WorkspaceGitCommitItem[] = [];
  if (hash) {
    const log = await git.run(['log', '-n', '12', '--no-show-signature', '--format=%H%x00%h%x00%s%x00%an%x00%cr']);
    for (const row of log.split('\n')) {
      const [hash, shortHash, subject, author, relativeDate] = row.split('\0');
      if (hash) recentCommits.push({
        hash, shortHash: shortHash || hash.slice(0, 7), subject: subject ?? '',
        author: author ?? '', relativeDate: relativeDate ?? ''
      });
    }
  }
  return { isGitRepo: true, currentBranch, ...(!head ? { detached: true } : {}), local, remote, recentCommits };
}

export async function getWorkspaceGitBranches(workspaceRoot: string): Promise<WorkspaceGitBranchesResult> {
  const git = new GitCommand(workspaceRoot);
  if (!await git.root()) return { isGitRepo: false, currentBranch: '', local: [], remote: [], recentCommits: [] };
  return branches(git);
}

type GuardSwitch = (root: string, change: () => Promise<WorkspaceGitBranchesResult>) => Promise<WorkspaceGitBranchesResult>;

export async function checkoutWorkspaceGitBranch(
  workspaceRoot: string, branch: string, create = false, guard?: GuardSwitch
): Promise<WorkspaceGitBranchesResult> {
  const clean = branch.trim();
  if (!clean || clean.startsWith('-') || clean === '@' || clean === 'HEAD' || /\s|\.\.|@\{|[\x00-\x1f~^:?*[\]\\]/.test(clean)) {
    throw new Error(`无效的分支名：${branch}`);
  }
  const git = new GitCommand(workspaceRoot, 18_000);
  const root = await git.root();
  if (!root) throw new Error('未检测到 Git 工作区');
  async function change() {
    // Never use ambiguous `checkout <name>`. A removed branch could match a
    // tracked file and silently discard that file's uncommitted edits.
    await git.run(create ? ['switch', '-c', clean] : ['switch', '--no-guess', '--', clean]);
    try {
      return await branches(new GitCommand(workspaceRoot, 8_000));
    } catch (err) {
      throw new Error(`已切换至 ${clean}，读取分支信息失败，请刷新：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return guard ? guard(root, change) : change();
}
