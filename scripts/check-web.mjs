// Run after pnpm build. Set PI_GO_CHROMIUM to a local Chrome, Chromium or Edge executable if needed.
// Real browser and loopback Host + Relay, isolated files. No browser download or model requests.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { checkChatHistory } from './check-chat-history.mjs';
import { checkUsage } from './check-web-usage.mjs';
import { checkChatUpload, checkFirstAttachment } from './check-chat-upload.mjs';
import { checkWorkspaceViews } from './check-workspace-views.mjs';
import { checkLocalPairing } from './check-local-pairing.mjs';

const executablePath = [
  process.env.PI_GO_CHROMIUM, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean)
    .flatMap(base => ['Google/Chrome', 'Microsoft/Edge'].map(name =>
      join(base, name, 'Application', name === 'Google/Chrome' ? 'chrome.exe' : 'msedge.exe'))),
  chromium.executablePath()
].find(file => file && existsSync(file));
assert(executablePath, 'Install Chrome/Chromium or set PI_GO_CHROMIUM to a browser executable');
const webDistDir = fileURLToPath(new URL('../packages/web/dist/', import.meta.url));
assert(existsSync(join(webDistDir, 'index.html')), 'Run pnpm build first');

const root = mkdtempSync(join(tmpdir(), 'pi-go-web-'));
const agent = join(root, 'agent');
const desktopRuntimeDir = join(homedir(), '.pi-go', 'runtime', 'pi');
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: agent, PI_GO_AUTO_UPDATE: '0', PI_OFFLINE: '1'
});

async function until(check, name) {
  const timeout = Date.now() + 12_000;
  while (!check()) {
    if (Date.now() > timeout) throw new Error('Timeout waiting for ' + name);
    await delay(40);
  }
}

async function checkViewport(browser, relay, host, config, width, relaySecret) {
  const mobile = width < 700;
  const context = await browser.newContext({
    viewport: { width, height: mobile ? 844 : 890 }, locale: 'zh-CN', reducedMotion: 'reduce'
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const main = page.locator('main');
  const button = name => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
  const text = name => main.getByText(name, { exact: true }).filter({ visible: true }).first();
  const input = name => main.getByPlaceholder(name).first();
  const reconnect = async () => {
    const previous = [...relay.clients][0].ws;
    previous.terminate();
    await until(() => relay.clients.size === 1 && [...relay.clients][0].ws !== previous && host.peers.size === 1, 'reconnect');
    await page.getByText(/已连接宿主机|已连接，部分 Pi 配置读取失败/).first().waitFor();
  };
  const checkDraft = async (name, title) => {
    const toggle = main.getByRole('button', { name }).first();
    const next = String((await toggle.getAttribute('aria-pressed')) !== 'true');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-pressed'), next);
    const refresh = main.getByTitle(title, { exact: true });
    await refresh.click();
    await page.waitForFunction(t => !document.querySelector('button[title="' + t + '"]')?.disabled, title);
    assert.equal(await toggle.getAttribute('aria-pressed'), next, 'Refresh discarded edits to ' + name);
    await reconnect();
    assert.equal(await toggle.getAttribute('aria-pressed'), next, 'Reconnect discarded edits to ' + name);
    await page.getByTitle('撤销未保存的修改').waitFor();
  };
  const openSettings = async () => {
    if (mobile) await page.getByTitle('展开侧边栏').first().click();
    await button('设置').click();
  };
  try {
    let { pairLink } = host.startPairWindow(90);
    const origin = new URL(pairLink).origin;
    // Prevent accidental contact with external providers during this test.
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    if (mobile) {
      // A link pinned to another Host must not bind or overwrite Relay preferences.
      const link = new URL(pairLink);
      const payload = JSON.parse(Buffer.from(link.hash.slice('#pair='.length), 'base64url').toString());
      const { generateIdentityKeyPair } = await import('../packages/protocol/dist/index.js');
      const other = generateIdentityKeyPair();
      payload.hostSignPub = other.publicKey;
      payload.hostId = other.id;
      link.hash = 'pair=' + Buffer.from(JSON.stringify(payload)).toString('base64url');
      // A rolling deployment can briefly make the entry JS unavailable.
      // The HTML fallback must work before React or any JS bundle loads.
      const entry = '**/assets/index-*.js';
      await page.route(entry, route => route.fulfill({ status: 503, contentType: 'text/plain', body: 'temporary' }));
      await page.goto(link.href);
      const retry = button('重新加载');
      await retry.waitFor();
      assert.equal(new URL(page.url()).hash, link.hash);
      await page.unroute(entry);
      await retry.click();
      await button('连接并绑定宿主机').waitFor();
      assert.equal(new URL(page.url()).hash, '', 'a consumed pairing link must be cleared');
      assert.equal(await page.locator('#startup-help').count(), 0);
      console.log('PASS retry after entry JS failure, pairing link consumed and cleared');
      await button('连接并绑定宿主机').click();
      await page.getByText(/主机身份不匹配|Host public key mismatch/).first().waitFor();
      assert.equal(await page.evaluate(() => localStorage.getItem('pigo_paired_hosts_v1')), null);
      assert.equal(await page.evaluate(() => localStorage.getItem('pigo_relay_url')), null);
      await page.goto('about:blank');
      pairLink = host.startPairWindow(90).pairLink;
    }
    await page.goto(pairLink);
    await button('连接并绑定宿主机').click();
    await until(() => relay.clients.size === 1 && host.peers.size === 1, 'pairing');
    await page.getByText(/部分 Pi 配置读取失败/).first().waitFor();
    const startup = await page.evaluate(() => performance.getEntriesByType('resource')
      .filter(item => item.name.endsWith('.js'))
      .map(item => ({ path: new URL(item.name).pathname, size: item.decodedBodySize })));
    assert(!startup.some(item => /mermaid|SettingsPane|ConversationDetail|magicContextViews/i.test(item.path)), 'Unexpected eager JS dependency');
    const firstSocket = [...relay.clients][0].ws;
    const sameTab = host.startPairWindow(90).pairLink;
    await page.evaluate(url => { location.href = url; }, sameTab);
    await button('连接并绑定宿主机').waitFor();
    assert.equal(new URL(page.url()).hash, '');
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: '连接新主机' }).waitFor({ state: 'hidden' });
    assert.equal([...relay.clients][0].ws, firstSocket, 'opening a second link must wait for confirmation');
    // A module preload can retry automatically. Simulate the entire outage
    // until the user explicitly requests a retry.
    let offline = true;
    let loads = 0;
    await page.route('**/assets/SettingsPane-*.js', route => {
      loads++;
      return offline ? route.fulfill({ status: 503, contentType: 'text/plain', body: 'Offline' }) : route.continue();
    });
    await openSettings();
    await page.getByText(/暂时无法打开设置/).first().waitFor();
    const failedLoads = loads;
    offline = false;
    await button('重试').click();
    await text('模型与供应商').waitFor();
    assert(failedLoads > 0 && loads > failedLoads);
    const groups = main.locator('.settings-group');
    assert.equal(await groups.count(), 4);
    const columns = await groups.evaluateAll(cards => new Set(cards.map(card => card.offsetLeft)).size);
    assert.equal(columns, mobile ? 1 : 2);
    const query = main.getByRole('textbox', { name: '搜索设置' });
    await query.fill('测试连接');
    await text('自托管 Relay').waitFor();
    assert.equal(await groups.count(), 1);
    await query.fill('没有这个选项');
    await text('没有匹配的设置').waitFor();
    await button('显示全部设置').click();
    assert.equal(await query.inputValue(), '');
    for (const [label, change, reset] of [
      ['对话字号', '偏大', '标准'], ['动效', '减弱', '标准'], ['运行中发消息', '插话', '排队']
    ]) {
      const option = name => main.getByRole('group', { name: label }).getByRole('button', { name });
      await option(change).click();
      assert.equal(await option(change).getAttribute('aria-pressed'), 'true');
      // Repeating a selection must not silently cycle to another value.
      await option(change).click();
      assert.equal(await option(change).getAttribute('aria-pressed'), 'true');
      await option(reset).click();
    }
    await query.fill('token');
    await text('使用统计').click();
    await main.locator('.usage-view').waitFor();
    assert.equal(await main.locator('.usage-view').evaluate(el => getComputedStyle(el).containerType), 'inline-size');
    await page.keyboard.press('Escape');
    await text('使用统计').waitFor();
    assert.equal(await query.inputValue(), 'token');
    await button('清空搜索').click();
    await text('模型与供应商').waitFor();
    assert.equal([...relay.clients][0].ws, firstSocket);

    assert.equal(await page.evaluate(() => performance.getEntriesByType('resource')
      .some(item => /\/(MagicContextPage|PiSettingsPage|CatalogPage|RelayHub)-.*\.js$/.test(item.name))), false,
      'unrelated settings editors were loaded while checking usage');
    const piChunk = '**/assets/PiSettingsPage-*.js';
    await page.route(piChunk, route => route.fulfill({ status: 503, contentType: 'text/plain', body: 'Offline' }));
    await text('Pi 配置').click();
    await main.getByText(/暂时无法打开Pi 配置/).waitFor();
    await button('返回上一页').click();
    await text('模型与供应商').waitFor();
    await page.unroute(piChunk);
    assert.equal([...relay.clients][0].ws, firstSocket);

    for (const name of ['Pi 配置', '标题总结模型', '工作区目录', '插件', '主题', '远程主机',
      '自托管 Relay', '已信任设备', '数据管理', '关于与更新']) {
      await text(name).click();
      await button('返回上一页').waitFor();
      await main.locator('fieldset').first().waitFor();
      assert(await main.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Horizontal overflow on ' + name);
      if (name === '主题') {
        await button('跟随系统').click();
        for (const colorScheme of ['dark', 'light']) {
          await page.emulateMedia({ colorScheme });
          await page.waitForFunction(mode => document.documentElement.dataset.mode === mode, colorScheme);
        }
        await button('浅色').click();
        await page.emulateMedia({ colorScheme: 'dark' });
        assert.equal(await page.locator('html').getAttribute('data-mode'), 'light');
      }
      if (name === '自托管 Relay') {
        const address = main.getByLabel('新设备默认 Relay 地址', { exact: true });
        const test = button('测试连接');
        const original = [...relay.clients][0].ws;
        const saved = () => page.evaluate(() => localStorage.getItem('pigo_relay_url'));
        const before = await saved();
        const admin = main.getByRole('button', { name: /Relay Host 中枢/ });
        assert.equal(await admin.getAttribute('aria-expanded'), 'false');
        await admin.click();
        const secretField = main.getByLabel('Relay 管理密钥', { exact: true });
        await secretField.fill(relaySecret);
        await button('登录管理').click();
        await text('在线主机 · 1').waitFor();
        await admin.click();
        await admin.click();
        assert.equal(await secretField.inputValue(), '');
        assert.equal(await text('在线主机 · 1').count(), 0);
        await admin.click();
        const hostRoute = main.getByRole('button', { name: /测试 Host 的连接地址/ });
        await hostRoute.click();
        assert.equal(await main.getByLabel('测试 Host 的连接地址', { exact: true }).inputValue(), origin);
        await hostRoute.click();
        await address.fill('');
        assert(await test.isDisabled());
        await address.fill(origin + '/wrong-prefix');
        await test.click();
        await main.getByText(/无法连接 Relay/).waitFor();
        await address.fill(origin.replace('http:', 'ws:') + '/ws/client');
        assert.equal(await main.getByText(/无法连接 Relay/).count(), 0);
        await test.click();
        await main.getByText(/连接成功 · \d+ ms/).waitFor();
        await until(() => relay.clients.size === 1, 'test socket cleanup');
        assert.equal([...relay.clients][0].ws, original, 'testing must not replace the paired connection');
        assert.equal(await saved(), before, 'testing must not save the draft');
        await page.getByTitle('撤销未保存的修改').click();
        assert.equal(await main.getByText(/连接成功 ·/).count(), 0);
        assert(await button('保存').isDisabled());
        const link = main.getByLabel('配对链接', { exact: true });
        const pair = main.getByRole('button', { name: '连接', exact: true });
        const next = host.startPairWindow(90).pairLink;
        await link.fill(origin);
        assert(await pair.isDisabled());
        await link.evaluate((input, value) => {
          const clipboardData = new DataTransfer();
          clipboardData.setData('text/plain', ' ' + value + '\n');
          input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
        }, next);
        assert.equal(await link.inputValue(), origin);
        await main.getByText(/目标宿主机 · 测试 Host/).waitFor();
        await address.fill(origin + '/draft');
        await link.press('Enter');
        await text('有未保存的更改').waitFor();
        await page.keyboard.press('Escape');
        assert.equal([...relay.clients][0].ws, original, 'cancelling navigation must keep the active client');
        await page.getByTitle('撤销未保存的修改').click();
        await link.press('Enter');
        await main.getByText('已连接 测试 Host', { exact: true }).waitFor();
        await until(() => relay.clients.size === 1 && [...relay.clients][0].ws !== original && host.peers.size === 1, 'settings link');
        assert.equal(await link.inputValue(), '');
        assert.equal(await saved(), before);
        assert(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('#pair='));
        await link.fill(next);
        await pair.click();
        await main.getByText(/链接无效、已使用或已过期/).waitFor();
        await until(() => relay.clients.size === 1 && host.peers.size === 1, 'restore after spent link');
        await button('清除链接').click();
        assert.equal(await main.getByText(/链接无效、已使用或已过期/).count(), 0);
        console.log('PASS link-only pairing, paste, Enter, draft protection and recovery on link reuse');
        console.log('PASS Relay test, failed prefix, unsaved draft, connection isolation and undo');
      }
      if (name === 'Pi 配置') {
        await checkDraft(/启用 Pi 工具/, '重新读取宿主机 Pi 配置');
        // A different client's edit updates the baseline. Revert must use that
        // newer value, keeping this client's unsaved toggle intact until then.
        const { effective } = await host.dispatchRpc({ method: 'piSettings.get' });
        const profile = { ...effective, skillsEnabled: !effective.skillsEnabled };
        await host.dispatchRpc({ method: 'piSettings.updateGlobal', params: { profile } });
        await main.getByText(/宿主机上的配置已更新/).waitFor();
        assert.equal(await main.getByRole('button', { name: /启用 Pi 工具/ }).first().getAttribute('aria-pressed'),
          String(!effective.toolsEnabled));
        const switchScope = main.getByRole('button', { name: /当前宿主机 ·/ });
        await switchScope.click();
        await text('有未保存的更改').waitFor();
        await page.keyboard.press('Escape');
        await page.getByTitle('撤销未保存的修改').waitFor();
        await switchScope.click();
        await button('放弃更改').click();
        await text('跟随全局默认').waitFor();
        await button('所有宿主机默认').click();
        assert(!(await page.getByTitle('撤销未保存的修改').isVisible()));
        const toolSwitch = main.getByRole('button', { name: /启用 Pi 工具/ }).first();
        assert.equal(await toolSwitch.getAttribute('aria-pressed'), String(effective.toolsEnabled));
        await toolSwitch.click();
        await switchScope.click();
        await button('保存并切换').click();
        await text('跟随全局默认').waitFor();
        const saved = await host.dispatchRpc({ method: 'piSettings.get' });
        assert.equal(saved.effective.toolsEnabled, !effective.toolsEnabled);
        assert.equal(saved.effective.skillsEnabled, profile.skillsEnabled);
      }
      if (name === '标题总结模型') {
        await main.getByRole('button', { name: /自动总结新会话标题/ }).click();
        const title = input('provider/model-id（如');
        await title.fill('invalid/');
        await page.keyboard.press('Control+s');
        await page.getByText(/请选择模型或填写/).first().waitFor();
        assert.equal(await title.inputValue(), 'invalid/');
        await title.fill('custom/model-v1');
        await page.keyboard.press('Control+s');
        await page.getByTitle('当前无未保存修改').waitFor();
        assert.equal((await host.dispatchRpc({ method: 'host.info' })).titleSummaryModel, 'custom/model-v1');
      }
      if (name === '工作区目录') {
        await button('＋ 添加主机目录').click();
        const picker = page.getByRole('dialog', { name: '浏览宿主机目录' });
        await picker.waitFor();
        await button('新建子文件夹').click();
        const folder = picker.getByPlaceholder('输入新文件夹名称…');
        await folder.fill('临时 项目');
        await folder.press('Escape');
        await folder.waitFor({ state: 'hidden' });
        assert(await picker.isVisible(), 'Escape dismissed the whole picker instead of the inline form');
        await button('新建子文件夹').click();
        await folder.fill('临时/项目');
        await button('创建').click();
        await page.getByText(/新建目录失败.*文件夹名称/).first().waitFor();
        assert.equal(await folder.inputValue(), '临时/项目');
        assert(!existsSync(join(agent, String(width), '项目')));
        await folder.fill('临时 项目');
        await button('创建').click();
        await button('添加工作区').click();
        await picker.waitFor({ state: 'hidden' });
        await text('临时 项目').waitFor();
        const path = join(agent, String(width), '临时 项目');
        assert(existsSync(path));
        assert.equal(host.store.listWorkspaces().filter(w => w.path === path).length, 1);
      }
      if (name === '远程主机' && !mobile) {
        // The previous link and its pin must not leak into a new pairing.
        const previous = [...relay.clients][0].ws;
        const { pairLink } = host.startPairWindow(90);
        await button('通过链接连接新主机').click();
        const link = page.getByLabel('配对链接', { exact: true });
        assert.equal(await link.inputValue(), '');
        await link.fill('ABCD-2345');
        await page.getByText(/请粘贴 Host 生成的完整链接/).waitFor();
        assert(await button('连接并绑定宿主机').isDisabled());
        assert.equal([...relay.clients][0].ws, previous);
        await link.fill(pairLink);
        assert.equal(await link.inputValue(), origin);
        await button('连接并绑定宿主机').click();
        await link.waitFor({ state: 'hidden' });
        await until(() => relay.clients.size === 1 && [...relay.clients][0].ws !== previous && host.peers.size === 1, 'pasted link');
        await page.getByText(/部分 Pi 配置读取失败/).first().waitFor();
        assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('pigo_paired_hosts_v1')).length), 1);
      }
      if (name === '插件') {
        await page.getByTitle('配置 Magic Context').first().click();
        await text('Magic Context').waitFor();
        await checkDraft(/宿主机总开关/, '从宿主机重新读取 magic-context.jsonc');
        await button('JSONC').click();
        await button('放弃更改').click();
        const json = main.locator('textarea[rows="18"]');
        await json.fill('{ broken');
        await button('摘要').click();
        await text('有未保存的更改').waitFor();
        await page.keyboard.press('Escape');
        assert.equal(await json.inputValue(), '{ broken');
        await page.getByTitle('撤销未保存的修改').click();
        await page.keyboard.press('Escape');
        await page.getByTitle('配置 Magic Context').first().waitFor();
      }
      await page.keyboard.press('Escape');
      await text('模型与供应商').waitFor().catch(error => {
        throw new Error('Escape did not return from ' + name, { cause: error });
      });
    }

    // A failed write must keep the draft and leave existing files intact.
    await text('模型与供应商').click();
    await text('部分 Pi 配置无法读取').waitFor();
    await button('＋ 自定义').click();
    await input('显示名称（如 My Proxy）').fill('Test provider');
    await input('Provider ID（如 my-proxy）').fill('ui-check');
    await input('Base URL（https://.../v1）').fill('https://test.invalid/v1');
    await input('API Key（可选）').fill('draft-only');
    await button('创建并进入').click();
    await page.getByText(/保存配置失败/).first().waitFor();
    assert.equal(await input('API Key（可选）').inputValue(), 'draft-only');
    assert(!existsSync(config.authPath));
    assert.equal(readFileSync(config.modelsPath, 'utf8'), '{"providers":[]}');
    writeFileSync(config.modelsPath, '{}');
    await button('创建并进入').click();
    await input('Model ID（如').fill('test-model');
    const contextSize = main.getByRole('textbox', { name: '上下文', exact: true });
    await contextSize.fill('12invalid');
    await button('添加并勾选').click();
    await page.getByText(/上下文窗口格式无效/).first().waitFor();
    await contextSize.fill('1M');
    await button('添加并勾选').click();
    await until(() => existsSync(config.settingsPath) &&
      JSON.parse(readFileSync(config.settingsPath, 'utf8')).enabledModels?.includes('ui-check/test-model'), 'model pin');
    const savedModel = () => JSON.parse(readFileSync(config.modelsPath, 'utf8')).providers['ui-check'].models[0];
    assert.equal(savedModel().contextWindow, 1_000_000);
    await text('test-model').click();
    await input('默认 1M').fill('131072');
    await page.keyboard.press('Escape');
    await button('保存并返回').click();
    await button('修改').waitFor();
    assert.equal(savedModel().contextWindow, 131_072);
    await button('修改').click();
    const key = input('输入 API Key（留空保持原密钥）');
    await key.fill('second-draft');
    await reconnect();
    assert.equal(await key.inputValue(), 'second-draft');
    await page.keyboard.press('Control+s');
    await until(() => JSON.parse(readFileSync(config.authPath, 'utf8'))['ui-check'].key === 'second-draft', 'provider save');
    await button('修改').waitFor();
    assert.equal(await key.inputValue(), '');
    assert.equal(await key.evaluate(el => {
      el.focus();
      return document.activeElement === el;
    }), false, 'Collapsed credential fields must not receive focus');
    await page.reload();
    await page.getByText(/已连接宿主机/).first().waitFor();
    await openSettings();
    await text('模型与供应商').click();
    await text('Test provider').click();
    await text('test-model').click();
    await text('设为默认模型').click();
    await text('当前默认').waitFor();
    const settings = () => JSON.parse(readFileSync(config.settingsPath, 'utf8'));
    assert.equal(settings().defaultProvider, 'ui-check');
    const removeModel = main.getByRole('button', { name: /删除自定义模型/ });
    await removeModel.click();
    const confirm = page.getByRole('dialog', { name: /删除自定义模型/ });
    await confirm.waitFor();
    await page.keyboard.press('Escape');
    await confirm.waitFor({ state: 'hidden' });
    await removeModel.waitFor();
    assert.equal(savedModel().id, 'test-model');
    await removeModel.click();
    await button('确认删除').click();
    const removeProvider = main.getByRole('button', { name: /删除自定义供应商/ });
    await removeProvider.waitFor();
    assert(!settings().enabledModels.includes('ui-check/test-model'));
    assert(!settings().defaultProvider && !settings().defaultModel);
    await removeProvider.click();
    await button('取消').click();
    await removeProvider.click();
    await button('确认删除').click();
    await button('＋ 自定义').waitFor();
    assert(!JSON.parse(readFileSync(config.modelsPath, 'utf8')).providers['ui-check']);
    assert.equal(JSON.parse(readFileSync(config.authPath, 'utf8'))['ui-check'].key, 'second-draft');
    assert.deepEqual(errors, []);
    console.log(`PASS ${width}px, ${startup.reduce((n, f) => n + f.size, 0)} initial JS bytes, settings, 503 recovery, drafts, reconnect and removal`);
  } finally {
    await context.close();
  }
}

let browser;
try {
  const { PiGoHostDaemon, HostStore, PiConfigManager, PiRuntimeManager, ReadOnlySessionIndexer } = await import('../packages/host/dist/index.js');
  const { PiGoRelayServer, ShortCodeGuard } = await import('../packages/relay/dist/index.js');
  browser = await chromium.launch({ headless: true, executablePath });
  const onlyUsage = process.argv.includes('--usage');
  const onlyDesktop = process.argv.includes('--desktop');
  const onlyWorkspace = process.argv.includes('--workspace');
  const onlyHistory = process.argv.includes('--history');
  const livePi = process.argv.includes('--live-pi');
  const runtime = livePi && new PiRuntimeManager({ configDir: join(root, 'runtime'), desktopRuntimeDir });
  const pi = runtime && await runtime.inspect(process.env.PI_BIN || 'pi', { checkLatest: false });
  if (livePi) assert(pi.binaryPath, 'Install Pi or set PI_BIN to an installed CLI');
  const widths = onlyWorkspace || onlyDesktop ? [1380] : onlyUsage && process.env.PI_GO_USAGE_WIDTHS ? process.env.PI_GO_USAGE_WIDTHS.split(',').map(Number) : [1380, 390];
  for (const width of widths) {
    const relaySecret = randomUUID();
    const relay = new PiGoRelayServer({
      port: 0, host: '127.0.0.1', relaySecret, webDistDir, updatePollMs: 0,
      // Each isolated browser context pairs from loopback, including the intentional failure.
      // The production five-per-minute limit is covered by relay.test.ts.
      shortCodeGuard: new ShortCodeGuard({ maxPerMin: 12 })
    });
    let host;
    let fixture;
    try {
      const { port } = await relay.start();
      const store = new HostStore(join(root, 'config-' + width));
      store.loadOrCreateConfig({ hostName: onlyUsage ? '示例宿主机' : '测试 Host', listenPort: 0, listenHost: '127.0.0.1',
        relayUrl: 'http://127.0.0.1:' + port, relaySecret, ...(pi ? { piCommand: pi.binaryPath } : {}) });
      const dir = join(agent, String(width));
      mkdirSync(dir, { recursive: true });
      const config = new PiConfigManager(dir);
      const project = livePi ? join(root, '项目 & 100% ' + width) : dir;
      if (livePi) {
        const { createAttachmentModel } = await import('./fixtures/attachment-model.mjs');
        Object.assign(process.env, {
          PI_CODING_AGENT_DIR: dir, PI_SESSIONS_DIR: join(dir, 'sessions'), NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1'
        });
        mkdirSync(project);
        fixture = createAttachmentModel({ pauseThirdRequest: true });
        // Exercise both Pi defaults and the explicit list written by Host settings.
        await fixture.start(dir, width >= 768 ? {} : { defaultTools: ['read', 'bash', 'edit', 'write'] });
      } else {
        writeFileSync(config.modelsPath, onlyUsage ? '{}' : '{"providers":[]}');
      }
      const firstWorkspace = !livePi && !onlyWorkspace && !onlyHistory && !onlyUsage;
      const workspace = firstWorkspace ? null : store.addWorkspace(project);
      host = new PiGoHostDaemon({
        store, piConfig: config, indexer: new ReadOnlySessionIndexer(join(dir, 'sessions')), forceMockPi: !livePi
      });
      const { listenPort } = await host.start();
      await until(() => relay.getHubSnapshot().hosts.length === 1, 'Host registration');
      if (onlyDesktop) {
        await checkLocalPairing(browser, 'http://127.0.0.1:' + port, listenPort, host);
        await until(() => host.peers.size === 0 && relay.clients.size === 0, 'desktop disconnect');
        continue;
      }
      if (firstWorkspace) {
        await checkFirstAttachment(browser, host, project, width);
        await until(() => host.peers.size === 0 && relay.clients.size === 0, 'first-workspace disconnect');
      }
      if (fixture) {
        const { checkLiveChat } = await import('./check-live-chat.mjs');
        await checkLiveChat({ browser, host, relay, width, until, fixture, workspace });
        continue;
      }
      if (onlyWorkspace) {
        await checkWorkspaceViews(browser, host, root, until);
        continue;
      }
      const onlyUploads = process.argv.includes('--attachments');
      if (!onlyUploads && !onlyUsage) {
        await checkChatHistory(browser, host, width, until);
        await until(() => host.peers.size === 0 && relay.clients.size === 0, 'history disconnect');
      }
      if (onlyHistory) continue;
      if (!onlyUploads) {
        await checkUsage(browser, host, width, until);
        await until(() => host.peers.size === 0 && relay.clients.size === 0, 'usage disconnect');
      }
      if (onlyUsage) continue;
      if (!onlyUploads && width === 1380) {
        await checkLocalPairing(browser, 'http://127.0.0.1:' + port, listenPort, host);
        await until(() => host.peers.size === 0 && relay.clients.size === 0, 'desktop disconnect');
        await checkWorkspaceViews(browser, host, root, until);
        await until(() => host.peers.size === 0 && relay.clients.size === 0, 'workspace disconnect');
      }
      if (!onlyUploads) {
        await checkViewport(browser, relay, host, config, width, relaySecret);
        await until(() => host.peers.size === 0 && relay.clients.size === 0, 'viewport disconnect');
      }
      await checkChatUpload(browser, relay, host, root, width, until);
    } finally {
      fixture?.stop();
      await host?.stop();
      await relay.stop();
    }
  }
} finally {
  await browser?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
