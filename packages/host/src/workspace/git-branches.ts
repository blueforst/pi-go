import type { WorkspaceGitBranchItem, WorkspaceGitBranchPage, WorkspaceGitBranchesResult, WorkspaceGitCommitItem } from '@pi-go/protocol';
import { collectBranches, previewText, type GitBranchCache, type RetainBranches } from './git-branch-pages.js';
import { readBranchTips } from './git-branch-tips.js';
import { GitCommand } from './git-command.js';

function tracking(value: string) {
  const ahead = value.match(/ahead\s+(\d+)/);
  const behind = value.match(/behind\s+(\d+)/);
  return {
    ...(ahead ? { ahead: Number(ahead[1]) } : {}),
    ...(behind ? { behind: Number(behind[1]) } : {})
  };
}

async function streamBranches(git: GitCommand, head: string, listing?: ReturnType<typeof collectBranches>) {
  const format = ['refname', 'upstream:short', 'upstream:track', 'objectname:short', 'subject', 'committerdate:relative', 'symref']
    .map(field => '%(' + field + ')').join('%00');
  const local: WorkspaceGitBranchItem[] = [];
  const remote: WorkspaceGitBranchItem[] = [];
  let legacyBytes = 0;
  // HEAD is the primary sort key so a current branch outside the first
  // date-sorted page never gets pushed out of view.
  await git.records(['for-each-ref', '--sort=refname', '--sort=-committerdate', '--sort=-HEAD',
    '--format=' + format, 'refs/heads/', 'refs/remotes/'], '\n', row => {
    if (!listing) {
      legacyBytes += Buffer.byteLength(row) + 1;
      if (legacyBytes > 4 * 1024 * 1024) throw new Error('Git 分支列表过大，请更新客户端以支持分页');
    }
    const [ref, upstream, track, lastCommitHash, lastCommitSubject, lastCommitDate, symbolic] = row.split('\0');
    if (!ref || symbolic) return;
    const isRemote = ref.startsWith('refs/remotes/');
    const name = ref.replace(/^refs\/(heads|remotes)\//, '');
    if (isRemote && (name.endsWith('/HEAD') || (!listing && remote.length >= 40))) return;
    const item = {
      name, current: ref === head,
      ...(isRemote ? { isRemote: true } : {}),
      ...(upstream ? { upstream } : {}), ...tracking(track ?? ''),
      lastCommitHash: lastCommitHash ?? '',
      lastCommitSubject: lastCommitSubject ?? '',
      lastCommitDate: lastCommitDate ?? ''
    };
    if (listing) listing.add(item);
    else (isRemote ? remote : local).push(item);
  });

  return { local, remote };
}

async function branches(
  git: GitCommand, page?: WorkspaceGitBranchPage, retain?: RetainBranches
): Promise<WorkspaceGitBranchesResult> {
  const listing = page ? collectBranches(git.cwd, page, retain) : undefined;
  const [head, hash] = await Promise.all([
    git.run(['symbolic-ref', '--quiet', 'HEAD'], { allowEmpty: true }).then(s => s.trim()),
    git.run(['rev-parse', '--verify', '--quiet', '--short', 'HEAD'], { allowEmpty: true }).then(s => s.trim())
  ]);
  const currentBranch = head.replace(/^refs\/heads\//, '') || hash || 'HEAD';
  const rows = listing && await readBranchTips(git, head, listing.add)
    ? undefined : await streamBranches(git, head, listing);
  const recentCommits: WorkspaceGitCommitItem[] = [];
  if (hash) {
    await git.records(['log', '-n', '12', '--no-show-signature', '--format=%H%x00%h%x00%s%x00%an%x00%cr'], '\n', row => {
      const [hash, shortHash, subject, author, relativeDate] = row.split('\0');
      if (hash) recentCommits.push({
        hash, shortHash: shortHash || hash.slice(0, 7),
        subject: page ? previewText(subject ?? '') : subject ?? '',
        author: page ? previewText(author ?? '', 512) : author ?? '', relativeDate: relativeDate ?? ''
      });
    });
  }
  const summary = { isGitRepo: true, currentBranch, ...(!head ? { detached: true } : {}), recentCommits };
  return listing ? listing.finish(summary) : { ...summary, ...rows! };
}

export async function getWorkspaceGitBranches(
  workspaceRoot: string, page?: WorkspaceGitBranchPage, cache?: GitBranchCache
): Promise<WorkspaceGitBranchesResult> {
  async function scan(root: string, request?: WorkspaceGitBranchPage, retain?: RetainBranches): Promise<WorkspaceGitBranchesResult> {
    const git = new GitCommand(root, undefined, cache?.reads);
    if (!await git.root()) return { isGitRepo: false, currentBranch: '', local: [], remote: [], recentCommits: [] };
    return branches(git, request, retain);
  }
  const result = await (page && cache ? cache.load(workspaceRoot, page, scan) : scan(workspaceRoot, page));
  // An empty upstream in the index marks a configured merge target. Only
  // compute ahead/behind for these visible rows, never the entire repo.
  const tracked = new Map<string, WorkspaceGitBranchItem>();
  for (const branch of result.local) {
    if (branch.upstream !== '') continue;
    delete branch.upstream;
    tracked.set('refs/heads/' + branch.name, branch);
  }
  if (tracked.size) {
    const git = new GitCommand(workspaceRoot, undefined, cache?.reads);
    await git.records(['for-each-ref', '--format=%(refname)%00%(objectname:short)%00%(upstream:short)%00%(upstream:track)',
      '--', ...tracked.keys()], '\n', row => {
      const [ref, hash, upstream, track] = row.split('\0');
      const item = ref && tracked.get(ref);
      if (item && upstream && item.lastCommitHash === hash) Object.assign(item, { upstream }, tracking(track ?? ''));
    });
  }
  return result;
}

type GuardSwitch = (root: string, change: () => Promise<WorkspaceGitBranchesResult>) => Promise<WorkspaceGitBranchesResult>;

export async function checkoutWorkspaceGitBranch(
  workspaceRoot: string, branch: string, create = false, guard?: GuardSwitch, refreshSeparately = false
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
    if (refreshSeparately) {
      return { isGitRepo: true, currentBranch: clean, refreshRequired: true, local: [], remote: [], recentCommits: [] };
    }
    try {
      return await branches(new GitCommand(workspaceRoot, 8_000));
    } catch (err) {
      throw new Error(`已切换至 ${clean}，读取分支信息失败，请刷新：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return guard ? guard(root, change) : change();
}
