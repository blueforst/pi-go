// Reorder real RPC replies between two temporary Git workspaces.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkDirectoryPicker } from './check-directory-picker.mjs';

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', timeout: 60_000 }).trim();
}

function repository(host, root, name) {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'branch-' + name);
  writeFileSync(join(dir, name + '.txt'), 'base\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'initial ' + name);
  if (name === 'beta') {
    writeFileSync(join(dir, 'beta.txt'), 'staged-beta\n');
    git(dir, 'add', '--', 'beta.txt');
  }
  writeFileSync(join(dir, name + '.txt'), 'current-' + name + '\n');
  return host.store.addWorkspace(dir, name);
}

function seedBranches(cwd, count) {
  const subject = '跨页查找 ' + 'branch preview '.repeat(32);
  const tip = git(cwd, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', subject);
  const refs = Array.from({ length: count }, (_, i) => {
    const number = String(i + 1).padStart(5, '0');
    return `create refs/heads/local-${number} ${tip}\ncreate refs/remotes/origin/远程-${number} ${tip}\n`;
  });
  execFileSync('git', ['-c', 'core.logAllRefUpdates=false', 'update-ref', '--stdin'],
    { cwd, input: refs.join(''), timeout: 60_000 });
  git(cwd, 'pack-refs', '--all');
}

const gitFile = i => '项目 [' + String(i).padStart(5, '0') + '] & 产品说明.md';

// Enough tracked changes to exceed a 4 MiB porcelain stream. Do the setup
// before pairing so slow disks cannot interfere with connection timeouts.
function largeRepository(host, root) {
  const repo = repository(host, root, 'large');
  const file = i => join(repo.path, 'group-' + String(Math.floor(i / 500)).padStart(3, '0'), gitFile(i));
  for (let i = 0; i < 120; ++i) mkdirSync(join(repo.path, 'group-' + String(i).padStart(3, '0')));
  for (let i = 0; i < 48_000; ++i) writeFileSync(file(i), 'original\n');
  git(repo.path, 'add', '.');
  git(repo.path, 'commit', '-qm', 'base');
  for (let i = 0; i < 60_000; ++i) writeFileSync(file(i), 'edited-' + i + '\n');
  return repo;
}

async function checkConcurrentListings(root) {
  const { GitChangeCache, getWorkspaceGitChanges } = await import('../packages/host/dist/workspace-inspect.js');
  const cache = new GitChangeCache();
  try {
    const start = performance.now();
    const pages = await Promise.all([
      {}, { offset: 59_940 }, { offset: 480, query: 'group-119' }, { query: '项目 [59999]' }
    ].map(options => getWorkspaceGitChanges(root, { ...options, summaryOnly: true, deferCounts: true }, cache)));
    assert(pages[0].snapshotId);
    assert(pages.every(page => page.snapshotId === pages[0].snapshotId), 'concurrent Git reads built separate indexes');
    assert(pages.every(page => page.countsDeferred && page.files.every(f => f.diffDeferred && !f.diff)));
    assert.deepEqual(pages.map(page => [page.matchedFiles, page.files.length]), [[60000, 60], [60000, 60], [500, 20], [1, 1]]);
    assert.equal(pages[2].files.at(-1).path, pages[3].files[0].path);
    console.log('PASS four concurrent views shared one 60k Git index. Host ms', Math.round(performance.now() - start));
  } finally {
    cache.clear();
  }
}

export async function checkWorkspaceViews(browser, host, root, until) {
  const first = repository(host, root, 'alpha');
  const second = repository(host, root, 'beta');
  const large = process.argv.includes('--workspace') && process.argv.includes('--large') && largeRepository(host, root);
  const branchCount = large ? 5_003 : 63;
  seedBranches(second.path, branchCount);
  const many = join(second.path, 'many');
  mkdirSync(many);
  writeFileSync(join(second.path, '.git', 'info', 'exclude'), '/many/\n');
  for (let i = 0; i < 250; i++) writeFileSync(join(many, 'entry-' + String(i).padStart(3, '0')), 'test');
  writeFileSync(join(many, '日志.txt'), '\n'.repeat(100_000) + 'last-line');
  writeFileSync(join(many, 'numbers.js'), '1,'.repeat(65_000));
  const context = await browser.newContext({ viewport: { width: 1380, height: 890 }, reducedMotion: 'reduce' });
  await context.addInitScript(() => {
    localStorage.setItem('pigo_enabled_plugins_v1', JSON.stringify({ magicContext: true }));
  });
  const original = host.runRpc;
  const calls = [];
  const times = [];
  const branchViews = [];
  let legacyBranches = false;
  let legacyPicker = false;
  let uncachedChanges = false;
  let gate;
  host.runRpc = async function (req, device) {
    calls.push(req);
    const target = req.method === 'directoryPicker.list' ? req.params.path : req.params?.workspaceId;
    const delay = gate && !gate.ready && req.method === gate.method && target === gate.workspaceId ? gate : null;
    const start = performance.now();
    if (legacyPicker && req.method === 'directoryPicker.list') {
      const { path, parent, directories } = await original.call(this, { ...req, params: { path: req.params.path } }, device);
      return { path, parent, directories };
    }
    const result = req.method === 'sessions.ctxStatus' ? {
      installed: true, sessionId: null, fetchedAt: Date.now(), rawText: '', availableCommands: [],
      fields: { warnings: [], historianRunner: 'fixture-' + req.params.workspaceId }
    } : await original.call(this, legacyBranches && req.method === 'workspaces.gitBranches'
      ? { ...req, params: { workspaceId: req.params.workspaceId } } : req, device);
    if (req.method === 'workspaces.gitBranches' && req.params.workspaceId === second.id) {
      branchViews.push({ ...result, bytes: Buffer.byteLength(JSON.stringify(result)) });
    }
    if (large && req.method === 'workspaces.gitChanges' && req.params.workspaceId === large.id) {
      times.push(Number((performance.now() - start).toFixed(2)));
      assert(result.files.length <= 60);
    }
    if (delay) {
      delay.ready = true;
      await delay.wait;
      if (delay.error) throw new Error(delay.error);
    }
    if (uncachedChanges && req.method === 'workspaces.gitChanges') {
      return { ...result, snapshotId: undefined };
    }
    return result;
  };
  try {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    let channel;
    page.on('websocket', ws => { channel = ws; });
    const { pairLink } = host.startPairWindow(90);
    const origin = new URL(pairLink).origin;
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    page.setDefaultTimeout(10_000);
    const button = name => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
    const choose = async ws => {
      await button('选择工作区目录').click();
      const picker = page.getByRole('dialog');
      await picker.getByTitle(ws.path, { exact: true }).click();
      await picker.waitFor({ state: 'hidden' });
    };
    const hold = (method, workspaceId = first.id) => {
      let release;
      const wait = new Promise(resolve => { release = resolve; });
      gate = { method, workspaceId, wait, release, ready: false };
    };
    const flush = async () => {
      const frame = channel.waitForEvent('framereceived', { timeout: 5000 });
      gate.release();
      gate = null;
      await frame;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    let loads = 0;
    let outage = true;
    await page.route('**/assets/ConversationDetail-*.js', route => {
      loads++;
      return outage ? route.fulfill({ status: 503, contentType: 'text/plain', body: 'offline' }) : route.continue();
    });
    await page.goto(pairLink);
    await button('连接并绑定宿主机').click();
    await page.getByText(/已连接宿主机|已连接，部分 Pi 配置读取失败/).first().waitFor();
    await choose(first);
    await checkDirectoryPicker(page, root, {
      calls, button, hold, flush, legacy: value => { legacyPicker = value; },
      waitForReply: () => until(() => gate.ready, 'delayed picker page')
    });
    const refreshStatus = page.getByTitle('刷新 ctx-status').first();
    const runner = page.getByTitle('配置 Magic Context 模型').first();
    await refreshStatus.click();
    await runner.getByText('fixture-' + first.id, { exact: true }).waitFor();
    hold('sessions.ctxStatus');
    await refreshStatus.click();
    await until(() => gate.ready, 'pending context status for the first workspace');
    await choose(second);
    await refreshStatus.click();
    await runner.getByText('fixture-' + second.id, { exact: true }).waitFor();
    await flush();
    assert.equal(await runner.innerText(), 'fixture-' + second.id, 'a stale Magic Context result overwrote the new workspace');
    await choose(first);
    await runner.getByText('fixture-' + first.id, { exact: true }).waitFor();
    const statusCalls = () => calls.filter(req => req.method === 'sessions.ctxStatus').length;
    const initialStatusCalls = statusCalls();
    await button('收起右侧栏').click();
    await runner.waitFor({ state: 'detached' });
    await choose(second);
    await choose(first);
    assert.equal(statusCalls(), initialStatusCalls, 'a hidden pane sent a context status query');
    await button('打开对话概览与详情').click();
    await runner.getByText('fixture-' + first.id, { exact: true }).waitFor();
    console.log('PASS Magic Context preserves isolated workspace results across delayed replies');
    const initialChannel = channel;
    const editor = page.locator('textarea.dsh-composer-input');
    await editor.fill('保留详情加载之前的草稿');
    assert.equal(loads, 0, 'opening a workspace should not download the inspector');
    await button('对话详情').click();
    const panel = page.locator('aside').filter({ has: page.getByText('对话详情', { exact: true }) });
    const label = text => panel.getByText(text, { exact: true }).first();
    await panel.getByText(/暂时无法打开对话详情/).waitFor();
    assert(loads > 0);
    const failed = loads;
    outage = false;
    await panel.getByRole('button', { name: '重试', exact: true }).click();
    await panel.getByRole('alert').waitFor({ state: 'hidden' });
    await button('文件').click();
    await label('alpha.txt').waitFor();
    assert(loads > failed);
    assert.equal(channel, initialChannel);
    assert.equal(await editor.inputValue(), '保留详情加载之前的草稿');
    await editor.fill('');
    console.log('PASS lazy conversation details, 503 retry without losing the socket or draft');
    hold('workspaces.readFile');
    await label('alpha.txt').click();
    await until(() => gate.ready, 'delayed file preview');
    await choose(second);
    await label('beta.txt').waitFor();
    await flush();
    assert(await label('beta.txt').isVisible(), 'a late preview replaced the new workspace');
    await label('beta.txt').click();
    await panel.getByTitle('复制文件内容').waitFor();
    assert((await panel.innerText()).includes('current-beta'));
    await panel.getByRole('button', { name: '返回' }).click();
    await label('many').click();
    const pages = panel.getByRole('navigation', { name: '目录文件' });
    const lastDirectory = () => calls.findLast(req => req.method === 'workspaces.files').params;
    await pages.getByRole('button', { name: '下一页' }).click();
    await label('entry-120').waitFor();
    const directoryToken = lastDirectory().snapshotId;
    assert(directoryToken && lastDirectory().offset === 120);
    assert(await panel.getByRole('button').count() < 150, 'directory must be paginated');
    const filter = panel.getByPlaceholder('过滤当前目录文件…');
    await filter.pressSequentially('日志', { delay: 15 });
    await label('日志.txt').waitFor();
    assert.equal(lastDirectory().snapshotId, directoryToken, 'the search should reuse the directory index');
    await panel.getByTitle('刷新目录').click();
    await until(() => !lastDirectory().snapshotId, 'manual directory refresh');
    await label('日志.txt').click();
    const linePages = panel.getByRole('navigation', { name: '预览行' });
    await linePages.waitFor();
    assert(await panel.locator('div').count() < 300, 'preview rendered every line');
    await linePages.getByRole('button', { name: '下一页' }).click();
    await label('181').waitFor();
    const jump = linePages.getByLabel('跳转到页码');
    await jump.fill('556');
    await jump.press('Enter');
    await label('100001').waitFor();
    await label('last-line').waitFor();
    await panel.getByRole('button', { name: '返回' }).click();
    await filter.fill('numbers');
    await label('numbers.js').click();
    assert(lastDirectory().snapshotId && lastDirectory().snapshotId !== directoryToken);
    await panel.getByTitle('复制文件内容').waitFor();
    assert(await panel.locator('span').count() < 150, 'minified input generated too many tokens');

    await choose(first);
    assert(!calls.some(req => req.method === 'workspaces.gitChanges'), 'a hidden Git tab triggered a status scan');
    hold('workspaces.gitChanges');
    await button('改动').click();
    await until(() => gate.ready, 'delayed Git diff');
    await choose(second);
    await label('beta.txt').waitFor();
    await flush();
    assert(await label('beta.txt').isVisible(), 'a late Git diff replaced the active changes');
    assert(!await label('alpha.txt').isVisible());
    await label('+current-beta').waitFor();
    const lists = () => calls.filter(req => req.method === 'workspaces.gitChanges' && req.params.summaryOnly);
    assert(lists().at(-1).params.deferCounts);
    const patches = () => calls.filter(req => req.method === 'workspaces.gitChanges' && req.params.file);
    assert.equal(patches().at(-1).params.file, 'beta.txt');
    assert.equal(patches().at(-1).params.fileStatus, 'M');
    assert(patches().at(-1).params.snapshotId);
    const net = patches().at(-1).params;
    const ranges = panel.getByRole('group', { name: '差异范围' });
    const chooseRange = name => ranges.getByRole('button', { name, exact: true }).click();
    await label('部分暂存').waitFor();
    await label('-base').waitFor();
    assert(!net.patchMode);
    const requests = patches().length;
    await chooseRange('已暂存');
    await label('+staged-beta').waitFor();
    assert.equal(patches().length, requests + 1);
    assert.deepEqual(patches().at(-1).params, { ...net, patchMode: 'staged' });
    assert(!await label('+current-beta').isVisible());
    hold('workspaces.gitChanges', second.id);
    await chooseRange('合计');
    await until(() => gate.ready, 'delayed net Git diff');
    await chooseRange('未暂存');
    await label('-staged-beta').waitFor();
    await flush();
    assert(await label('-staged-beta').isVisible(), 'a late net patch replaced the unstaged preview');
    assert(await label('+current-beta').isVisible());
    assert.equal(patches().length, requests + 3);
    assert.deepEqual(patches().at(-1).params, { ...net, patchMode: 'unstaged' });
    if (process.env.PI_GO_SCREENSHOTS) {
      mkdirSync(process.env.PI_GO_SCREENSHOTS, { recursive: true });
      await panel.screenshot({ path: join(process.env.PI_GO_SCREENSHOTS, 'git-staging.png') });
    }
    await label('beta.txt').click();
    const before = patches().length;
    await label('统计行数').click();
    await label('−1').waitFor();
    assert.equal(patches().length, before, 'counting lines reopened a collapsed single file');
    assert.equal(await label('beta.txt').locator('xpath=ancestor::button[1]').getAttribute('aria-expanded'), 'false');
    for (let i = 0; i < 68; i++) writeFileSync(join(second.path, 'item-' + String(i).padStart(2, '0')), 'added-' + i + '\n');
    await panel.getByTitle('刷新 Git 改动').click();
    const diffPages = panel.getByRole('navigation', { name: '改动文件' });
    await diffPages.waitFor();
    assert(!lists().at(-1).params.snapshotId, 'manual refresh must scan for new files');
    await label('69 文件').waitFor();
    await label('item-58').scrollIntoViewIfNeeded();
    assert((await diffPages.boundingBox()).y > 0, 'page controls disappeared near the last row');
    await diffPages.getByRole('button', { name: '下一页' }).click();
    await label('item-67').waitFor();
    assert((await label('69 文件').boundingBox()).y > 0, 'new page did not start at the top');
    const secondPage = lists().at(-1).params;
    assert(secondPage.snapshotId && secondPage.deferCounts && secondPage.offset === 60);
    assert.equal(patches().length, before, 'a collapsed patch was fetched');
    await label('item-67').click();
    await label('+added-67').waitFor();
    assert.equal(patches().length, before + 1);
    assert.equal(patches().at(-1).params.file, 'item-67');
    assert.equal(patches().at(-1).params.fileStatus, '?');
    assert.equal(patches().at(-1).params.offset, 60);
    assert.equal(patches().at(-1).params.snapshotId, secondPage.snapshotId);
    await label('统计本页行数').click();
    await label('+9').waitFor();
    assert.equal(lists().at(-1).params.snapshotId, secondPage.snapshotId);
    assert.equal(lists().at(-1).params.deferCounts, false);
    assert.equal(patches().length, before + 1, 'page statistics reloaded an active patch');
    writeFileSync(join(second.path, 'item-67'), 'updated\n');
    await panel.getByTitle('刷新 Git 改动').click();
    await label('+updated').waitFor();
    assert(!lists().at(-1).params.snapshotId);
    assert.notEqual(patches().at(-1).params.snapshotId, secondPage.snapshotId);
    assert.equal(patches().length, before + 2);

    const patchLine = i => '第 ' + i + ' 行 · Unicode 预览 😀';
    writeFileSync(join(second.path, 'item-67'), Array.from({ length: 3000 }, (_, i) => patchLine(i)).join('\n'));
    await panel.getByTitle('刷新 Git 改动').click();
    const preview = panel.getByRole('navigation', { name: '差异行' });
    await preview.waitFor();
    await label('+' + patchLine(0)).waitFor();
    await label('复制本页').waitFor();
    assert.equal(patches().at(-1).params.patchPage, 'first');
    assert(!await label('+' + patchLine(177)).isVisible());
    const listCount = lists().length;
    const patchCount = patches().length;
    writeFileSync(join(second.path, 'item-67'), 'updated\n');
    await preview.getByRole('button', { name: '下一页' }).click();
    await label('+' + patchLine(177)).waitFor();
    const pageId = patches().at(-1).params.patchPage.id;
    assert(pageId);
    const go = preview.getByLabel('跳转到页码');
    await go.fill('17');
    await go.press('Enter');
    await label('+' + patchLine(2999)).waitFor();
    assert.deepEqual(patches().at(-1).params.patchPage, { id: pageId, index: 16 });
    assert.equal(patches().length, patchCount + 2);
    assert.equal(lists().length, listCount, 'paging a patch should not reload the list');
    assert(await panel.locator('div').count() < 350, 'mounted an entire long patch');
    if (process.env.PI_GO_SCREENSHOTS) await panel.screenshot({ path: join(process.env.PI_GO_SCREENSHOTS, 'git-patch.png') });
    hold('workspaces.gitChanges', second.id);
    gate.error = '文件差异预览已过期';
    await preview.getByRole('button', { name: '上一页' }).click();
    await until(() => gate.ready, 'expired patch page');
    await flush();
    await label('重新读取').waitFor();
    assert(await label('+' + patchLine(2999)).isVisible(), 'an expired page hid the current preview');
    await label('重新读取').click();
    await label('+updated').waitFor();
    assert.equal(patches().at(-1).params.patchPage, 'first');
    assert.equal(lists().length, listCount);
    assert.equal(patches().length, patchCount + 4);
    console.log('PASS on-demand patch pages, direct jump, expired preview recovery without rescanning the list');

    // An up-to-date listing is still on its way when the user goes back.
    // Reading the previous snapshot here would silently discard the refresh.
    await label('item-67').click();
    const oldSnapshot = patches().at(-1).params.snapshotId;
    const collapsedCount = patches().length;
    hold('workspaces.gitChanges', second.id);
    writeFileSync(join(second.path, '00-fresh'), 'on the first page\n');
    await panel.getByTitle('刷新 Git 改动').click();
    await until(() => gate.ready, 'delayed refresh before paging');
    const refreshing = lists().length;
    await diffPages.getByRole('button', { name: '上一页' }).click();
    await flush();
    await until(() => lists().length > refreshing, 'new first page');
    const firstPage = lists().at(-1).params;
    assert.notEqual(firstPage.snapshotId, oldSnapshot, 'a page request superseded a refresh with the old index');
    assert(firstPage.snapshotId && firstPage.offset === 0, 'paging caused a second full scan');
    await label('00-fresh').waitFor();
    assert.equal(lists().length, refreshing + 1);

    hold('workspaces.gitChanges', second.id);
    writeFileSync(join(second.path, 'new-search-result'), 'added during refresh\n');
    await panel.getByTitle('刷新 Git 改动').click();
    await until(() => gate.ready, 'delayed refresh before search');
    const searching = lists().length;
    const searchPaths = panel.getByRole('searchbox', { name: '筛选改动路径' });
    await searchPaths.fill('new-search');
    // Keep the response in flight beyond the input debounce interval.
    await page.waitForTimeout(270);
    await searchPaths.fill('new-search-result');
    await page.waitForTimeout(270);
    await flush();
    await label('new-search-result').waitFor();
    assert.equal(lists().length, searching + 1, 'multiple searches raced an outstanding scan');
    assert.equal(lists().at(-1).params.query, 'new-search-result');
    assert(lists().at(-1).params.snapshotId && lists().at(-1).params.snapshotId !== firstPage.snapshotId);
    assert.equal(patches().length, collapsedCount, 'navigating mid-refresh should not reopen patches');
    console.log('PASS page and path changes reuse the newest in-flight Git scan');

    // The real Host still supports path filters when an index is too
    // large. Drop its token here to exercise that UI with a small fixture.
    uncachedChanges = true;
    await panel.getByTitle('刷新 Git 改动').click();
    const submitFilter = panel.getByRole('button', { name: '应用路径筛选' });
    await submitFilter.waitFor();
    const uncachedStart = lists().length;
    await searchPaths.fill('item-');
    await page.waitForTimeout(270);
    await searchPaths.fill('item-67');
    await page.waitForTimeout(270);
    assert.equal(lists().length, uncachedStart, 'typing triggered a full Git scan');
    assert(await label('new-search-result').isVisible());
    await searchPaths.press('Enter');
    await label('item-67').waitFor();
    assert.equal(lists().length, uncachedStart + 1);
    assert.equal(lists().at(-1).params.query, 'item-67');
    assert(!lists().at(-1).params.snapshotId);
    await label('item-67').click();
    await label('+updated').waitFor();
    await searchPaths.fill('');
    await submitFilter.click();
    await diffPages.waitFor();
    assert.equal(lists().length, uncachedStart + 2);
    assert(!lists().at(-1).params.query);
    uncachedChanges = false;
    console.log('PASS uncached Git searches run once per explicit submission');

    await choose(first);
    hold('workspaces.gitBranches');
    await button('分支').click();
    await until(() => gate.ready, 'delayed Git branches');
    await choose(second);
    await label('branch-beta').waitFor();
    await flush();
    assert(await label('branch-beta').isVisible(), 'a late branch list replaced the active repository');
    const firstBranches = branchViews.at(-1);
    const snapshot = firstBranches.page.snapshotId;
    assert(snapshot && firstBranches.local.length === 30 && firstBranches.remote.length === 0);
    assert.equal(firstBranches.page.localTotal, branchCount + 1);
    assert.equal(firstBranches.page.remoteTotal, branchCount);
    assert.equal(await panel.getByTitle(/^切换到 local-/).count(), 29);
    const localNav = panel.getByRole('navigation', { name: '本地分支' });
    const remoteNav = panel.getByRole('navigation', { name: '远程分支' });
    const next = nav => nav.getByRole('button', { name: '下一页' }).click();
    const filterBranches = panel.getByPlaceholder('搜索本地或远程分支…');
    await next(localNav);
    await label('local-00030').waitFor();
    await button('远程分支（' + branchCount + '）').click();
    await label('origin/远程-00001').waitFor();
    assert(await label('origin/远程-00001').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
    await next(remoteNav);
    await label('origin/远程-00031').waitFor();
    assert(await label('local-00030').isVisible());
    const lastBranch = '远程-' + String(branchCount).padStart(5, '0');
    hold('workspaces.gitBranches', second.id);
    await filterBranches.fill('跨页查找');
    await until(() => gate.ready, 'delayed branch search');
    await filterBranches.fill(lastBranch);
    await label('origin/' + lastBranch).waitFor();
    await flush();
    assert(await label('origin/' + lastBranch).isVisible());
    assert(!await label('local-00001').isVisible());
    assert(branchViews.every(view => view.page.snapshotId === snapshot && view.local.length <= 30 && view.remote.length <= 30));
    await filterBranches.fill('');
    await label('branch-beta').waitFor();
    assert(!await label('origin/远程-00001').isVisible());
    git(second.path, 'branch', 'after-refresh', 'local-00001');
    await panel.getByTitle('刷新分支').click();
    await label('after-refresh').waitFor();
    assert.notEqual(branchViews.at(-1).page.snapshotId, snapshot);
    if (!large) {
      legacyBranches = true;
      await panel.getByTitle('刷新分支').click();
      await until(() => !branchViews.at(-1).page, 'legacy Host response');
      await panel.locator('button[title="刷新分支"]:enabled').waitFor();
      const previous = branchViews.length;
      await filterBranches.fill('local-00063');
      await label('local-00063').waitFor();
      await filterBranches.fill('');
      await label('branch-beta').waitFor();
      assert.equal(branchViews.length, previous, 'legacy search should stay local');
      legacyBranches = false;
    }
    console.log('PASS', branchCount * 2 + 1, 'branches, lazy remote pages, search and refresh,', firstBranches.bytes, 'initial bytes');
    await button('新建').click();
    const branch = panel.getByPlaceholder(/新分支名/);
    await branch.fill('feature/only-for-beta');
    hold('workspaces.gitBranches', second.id);
    gate.error = '模拟刷新失败';
    await branch.press('Enter');
    await label('feature/only-for-beta').waitFor();
    await until(() => gate.ready, 'follow-up after checkout');
    assert(await label('正在读取 Git 分支…').isVisible());
    assert.equal(await panel.getByTitle(/^切换到 /).count(), 0);
    await flush();
    await panel.getByText(/模拟刷新失败/).first().waitFor();
    assert(await label('feature/only-for-beta').isVisible());
    await panel.getByTitle('刷新分支').click();
    await label('local-00001').waitFor();
    assert.equal(branchViews.at(-1).local[0].name, 'feature/only-for-beta');
    const checkouts = calls.filter(req => req.method === 'workspaces.gitCheckout');
    assert.deepEqual(checkouts.map(req => req.params.workspaceId), [second.id]);
    assert.equal(git(first.path, 'branch', '--show-current'), 'branch-alpha');
    assert.equal(git(second.path, 'branch', '--show-current'), 'feature/only-for-beta');
    if (large) {
      await choose(large);
      const count = patches().length;
      await button('改动').click();
      await label('60000 文件').waitFor({ timeout: 20_000 });
      await label(gitFile(0)).waitFor();
      const rows = panel.locator('button[aria-expanded]').filter({ hasText: '产品说明.md' });
      assert.equal(await rows.count(), 60);
      const input = diffPages.getByLabel('跳转到页码');
      await label(gitFile(59)).scrollIntoViewIfNeeded();
      if (process.env.PI_GO_SCREENSHOTS) {
        mkdirSync(process.env.PI_GO_SCREENSHOTS, { recursive: true });
        await panel.screenshot({ path: join(process.env.PI_GO_SCREENSHOTS, 'git-scrolled.png') });
      }
      await input.fill('1000');
      await input.press('Enter');
      await label(gitFile(59_999)).waitFor();
      assert((await label(gitFile(59_940)).boundingBox()).y > 0, 'page jump kept stale scroll offset');
      assert.equal(await rows.count(), 60);
      assert.equal(patches().length, count);
      assert.equal(lists().at(-1).params.offset, 59_940);
      const id = lists().at(-1).params.snapshotId;
      assert(id);
      await label(gitFile(59_940)).click();
      await label('+edited-59940').waitFor();
      assert.equal(patches().at(-1).params.snapshotId, id);
      await input.fill('2');
      await input.press('Enter');
      await label(gitFile(60)).click();
      await label('+edited-60').waitFor();
      assert.equal(patches().length, count + 2);
      assert.equal(patches().at(-1).params.snapshotId, id);
      assert.equal(await rows.count(), 60);
      assert.equal(times.length, 5, 'expected one listing, two pages, two patches');
      if (process.env.PI_GO_SCREENSHOTS) {
        mkdirSync(process.env.PI_GO_SCREENSHOTS, { recursive: true });
        await panel.screenshot({ path: join(process.env.PI_GO_SCREENSHOTS, 'git-large.png') });
      }
      console.log('PASS 60000 changes, 60 mounted rows, Host ms [open, page 1000, untracked, page 2, tracked]', times);
      const search = panel.getByRole('searchbox', { name: '筛选改动路径' });
      await search.fill('GROUP-119/');
      await label('500 / 60000 文件').waitFor();
      assert.equal(await rows.count(), 60);
      await input.fill('9');
      await input.press('Enter');
      await label(gitFile(59_999)).waitFor();
      assert.equal(await rows.count(), 20);
      await label(gitFile(59_980)).click();
      await label('+edited-59980').waitFor();
      assert.equal(patches().at(-1).params.query, 'GROUP-119/');
      await label('统计本页行数').click();
      await label('+20').waitFor();
      if (process.env.PI_GO_SCREENSHOTS) {
        await panel.screenshot({ path: join(process.env.PI_GO_SCREENSHOTS, 'git-filter.png') });
      }
      await search.fill('不存在的改动');
      await label('没有匹配的改动').waitFor();
      await search.fill('项目 [59999]');
      await label('1 / 60000 文件').waitFor();
      assert.equal(await rows.count(), 1);
      assert.equal(patches().length, count + 3, 'search should never open a patch');
      await search.fill('');
      await label(gitFile(0)).waitFor();
      assert.equal(lists().at(-1).params.snapshotId, id);
      assert.equal(await rows.count(), 60);
      console.log('PASS cross-page path query, filtered patch, statistics and clear. Host ms', times.slice(5));
      await checkConcurrentListings(large.path);
    } else {
      // A completed turn refreshes the requested page, even if the previous
      // listing has not yet arrived. Old pages must not replace new data.
      await button('改动').click();
      await label('item-00').waitFor();
      hold('workspaces.gitChanges', second.id);
      await diffPages.getByRole('button', { name: '下一页' }).click();
      await until(() => gate.ready, 'delayed second page');
      const beforeTurn = lists().length;
      writeFileSync(join(second.path, 'item-68'), 'new during chat\n');
      await page.locator('textarea.dsh-composer-input').fill('测试翻页');
      await button('发送').click();
      await until(() => lists().length > beforeTurn, 'refresh after turn');
      assert.equal(lists().at(-1).params.offset, 60, 'turn refresh reset a pending page');
      assert(!lists().at(-1).params.snapshotId);
      await label('item-68').waitFor();
      await flush();
      assert(await label('item-68').isVisible(), 'late page replaced fresh changes');
      assert.equal(lists().length, beforeTurn + 1, 'a single turn triggered redundant scans');
    }
    assert.deepEqual(errors, []);
    console.log('PASS workspace isolation, pages, 100k lines, minified file, delayed previews, Git diff, branches and checkout');
  } finally {
    gate?.release();
    host.runRpc = original;
    await context.close();
  }
}
