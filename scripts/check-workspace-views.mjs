// Reorder real RPC replies between two temporary Git workspaces.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', timeout: 8000 }).trim();
}

function repository(host, root, name) {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'branch-' + name);
  writeFileSync(join(dir, name + '.txt'), 'base\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'initial ' + name);
  writeFileSync(join(dir, name + '.txt'), 'current-' + name + '\n');
  return host.store.addWorkspace(dir, name);
}

export async function checkWorkspaceViews(browser, host, root, until) {
  const first = repository(host, root, 'alpha');
  const second = repository(host, root, 'beta');
  const many = join(second.path, 'many');
  mkdirSync(many);
  writeFileSync(join(second.path, '.git', 'info', 'exclude'), '/many/\n');
  for (let i = 0; i < 250; i++) writeFileSync(join(many, 'entry-' + String(i).padStart(3, '0')), 'test');
  writeFileSync(join(many, '日志.txt'), '\n'.repeat(100_000) + 'last-line');
  writeFileSync(join(many, 'numbers.js'), '1,'.repeat(65_000));
  const context = await browser.newContext({ viewport: { width: 1380, height: 890 }, reducedMotion: 'reduce' });
  const original = host.runRpc;
  const calls = [];
  let gate;
  host.runRpc = async function (req, device) {
    calls.push(req);
    const delay = gate && req.method === gate.method && req.params.workspaceId === first.id ? gate : null;
    const result = await original.call(this, req, device);
    if (delay) {
      delay.ready = true;
      await delay.wait;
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
    const hold = method => {
      let release;
      const wait = new Promise(resolve => { release = resolve; });
      gate = { method, wait, release, ready: false };
    };
    const flush = async () => {
      const frame = channel.waitForEvent('framereceived', { timeout: 5000 });
      gate.release();
      gate = null;
      await frame;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    await page.goto(pairLink);
    await button('连接并绑定宿主机').click();
    await page.getByText(/已连接宿主机|已连接，部分 Pi 配置读取失败/).first().waitFor();
    await choose(first);
    await button('对话详情').click();
    const panel = page.locator('aside').filter({ has: page.getByText('对话详情', { exact: true }) });
    const label = text => panel.getByText(text, { exact: true }).first();
    await button('文件').click();
    await label('alpha.txt').waitFor();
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
    await pages.getByRole('button', { name: '下一页' }).click();
    await label('entry-120').waitFor();
    assert(await panel.getByRole('button').count() < 150, 'directory must be paginated');
    const filter = panel.getByPlaceholder('过滤当前目录文件…');
    await filter.fill('日志');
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
    await panel.getByTitle('复制文件内容').waitFor();
    assert(await panel.locator('span').count() < 150, 'minified input generated too many tokens');

    await choose(first);
    hold('workspaces.gitChanges');
    await button('改动').click();
    await until(() => gate.ready, 'delayed Git diff');
    await choose(second);
    await label('beta.txt').waitFor();
    await flush();
    assert(await label('beta.txt').isVisible(), 'a late Git diff replaced the active changes');
    assert(!await label('alpha.txt').isVisible());
    await label('+current-beta').waitFor();
    assert(calls.some(req => req.method === 'workspaces.gitChanges' && req.params.summaryOnly));
    const patches = () => calls.filter(req => req.method === 'workspaces.gitChanges' && req.params.file);
    assert.equal(patches().at(-1).params.file, 'beta.txt');
    await label('beta.txt').click();
    const before = patches().length;
    for (let i = 0; i < 68; i++) writeFileSync(join(second.path, 'item-' + String(i).padStart(2, '0')), 'added-' + i + '\n');
    await panel.getByTitle('刷新 Git 改动').click();
    const diffPages = panel.getByRole('navigation', { name: '改动文件' });
    await diffPages.getByRole('button', { name: '下一页' }).click();
    await label('item-67').waitFor();
    assert.equal(patches().length, before, 'a collapsed patch was fetched');
    await label('item-67').click();
    await label('+added-67').waitFor();
    assert.equal(patches().length, before + 1);
    assert.equal(patches().at(-1).params.file, 'item-67');

    await choose(first);
    hold('workspaces.gitBranches');
    await button('分支').click();
    await until(() => gate.ready, 'delayed Git branches');
    await choose(second);
    await label('branch-beta').waitFor();
    await flush();
    assert(await label('branch-beta').isVisible(), 'a late branch list replaced the active repository');
    await button('新建').click();
    const branch = panel.getByPlaceholder(/新分支名/);
    await branch.fill('feature/only-for-beta');
    await branch.press('Enter');
    await label('feature/only-for-beta').waitFor();
    const checkouts = calls.filter(req => req.method === 'workspaces.gitCheckout');
    assert.deepEqual(checkouts.map(req => req.params.workspaceId), [second.id]);
    assert.equal(git(first.path, 'branch', '--show-current'), 'branch-alpha');
    assert.equal(git(second.path, 'branch', '--show-current'), 'feature/only-for-beta');
    assert.deepEqual(errors, []);
    console.log('PASS workspace isolation, pages, 100k lines, minified file, delayed previews, Git diff, branches and checkout');
  } finally {
    gate?.release();
    host.runRpc = original;
    await context.close();
  }
}
