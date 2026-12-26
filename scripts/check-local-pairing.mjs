// Exercise desktop settings in Chromium with simulated Tauri commands and
// Pi metadata/updates. Pairing and the encrypted channel use a real Host.
import assert from 'node:assert/strict';

// Simulate a new desktop account. Use the real Tauri JS Channel so the
// production build also has to load and release its progress callback.
async function checkRuntimeSetup(browser, origin) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 740 }, locale: 'zh-CN' });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.addInitScript(() => {
      const callbacks = new Map();
      const env = {
        runtimeDir: 'C:\\测试账号\\.pi-go\\runtime', nodeInstalled: false, npmInstalled: false,
        dependenciesReady: false, canRepairDependencies: true, canCancelInstall: true,
        hostInstalled: false, hostRunning: false, piInstalled: false
      };
      let id = 0;
      let currentRepair;
      window.callbackCount = () => callbacks.size;
      window.mountOfflinePi = () => { env.offlinePiVersion = '1.12.0'; };
      window.__TAURI_INTERNALS__ = {
        transformCallback(fn) { callbacks.set(++id, fn); return id; },
        unregisterCallback(id) { callbacks.delete(id); },
        async invoke(command, args) {
          if (command === 'desktop_env_status') return { ...env };
          if (command === 'install_local_host') {
            const progress = callbacks.get(args.progress.id);
            progress({ index: 0, message: '正在校验 node-test.zip' });
            await new Promise(resolve => { window.finishInstall = resolve; });
            progress({ index: 1, end: true });
            Object.assign(env, {
              nodeInstalled: true, nodeManaged: true, nodeVersion: '24.22.3',
              npmInstalled: true, npmVersion: '11.19.1',
              hostInstalled: true, hostManaged: true, searchTools: [{ name: 'rg', managed: false }]
            });
            return { ok: true, source: 'host', output: 'Git 下载失败', warning: 'Git 下载失败' };
          }
          if (command === 'cancel_local_install') {
            if (args.id !== currentRepair) return false;
            window.finishRepair(true);
            return true;
          }
          if (command === 'repair_local_dependencies') {
            const progress = callbacks.get(args.progress.id);
            currentRepair = args.progress.id;
            progress({ index: 0, message: '正在验证 Git 和 Bash' });
            const cancelled = await new Promise(resolve => { window.finishRepair = resolve; });
            currentRepair = undefined;
            progress({ index: 1, end: true });
            if (cancelled) return { ok: false, source: 'dependencies', error: '安装已取消' };
            Object.assign(env, {
              gitManaged: true, gitVersion: '2.56.1', bashVersion: '5.3.20', dependenciesReady: true,
              searchTools: [{ name: 'rg', managed: true, version: '16.0.0' }, { name: 'fd', managed: false, version: '10.5.2' }]
            });
            return { ok: true, source: 'dependencies', output: '已自动配置 Git 和 Bash' };
          }
          if (command === 'install_or_update_local_pi' && args.offline) {
            const progress = callbacks.get(args.progress.id);
            window.localPiRequest = [args.packageSpec, args.globalInstall];
            progress({ index: 0, end: true });
            return { ok: false, source: 'npm-offline', error: 'Pi 离线包校验失败' };
          }
          if (command === 'install_or_update_local_pi' && args.globalInstall) {
            const progress = callbacks.get(args.progress.id);
            progress({ index: 0, message: '正在全局安装 Pi 内核' });
            await new Promise(resolve => { window.finishGlobal = resolve; });
            progress({ index: 1, end: true });
            return {
              ok: true, source: 'npm-global', version: '1.4.0', output: '全局 Pi v1.4.0 · C:\\npm\\pi.cmd',
              warning: '已全局安装 Pi v1.4.0，请将全局命令目录加入 PATH 或使用托管安装'
            };
          }
          return null;
        }
      };
    });
    const button = name => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
    const runtime = page.getByText('本机 Host 与 Pi 内核', { exact: true }).first();
    const tools = page.getByRole('group', { name: '本机依赖' });
    await page.goto(origin);
    await button('输入 8 位配对码连接宿主机').waitFor();
    await button('配置本机 Host 与 Pi').click();
    await tools.getByText('Node 待配置').waitFor();
    assert.equal(await button('补齐依赖').count(), 0);
    assert(await button('一键安装 Pi 内核').isEnabled());
    await button('安装内置 Host').click();
    const progress = page.getByText('正在校验 node-test.zip', { exact: true });
    await progress.waitFor();
    assert(await button('一键安装 Pi 内核').isDisabled());
    await button('返回上一页').click();
    await runtime.click();
    await progress.waitFor();
    assert(await button('重新检测').isDisabled());
    await page.evaluate(() => window.finishInstall());
    await tools.getByText(/Node v24\.22\.3.*托管/).waitFor();
    await tools.getByText('rg 待配置').waitFor();
    await button('补齐依赖').click();
    await page.getByText('正在验证 Git 和 Bash', { exact: true }).waitFor();
    assert(await button('启动本机 Host').isDisabled());
    assert(await button('一键安装 Pi 内核').isDisabled());
    assert(await button('重新安装内置 Host').isDisabled());
    await button('取消安装').click();
    await button('补齐依赖').waitFor();
    assert.equal(await button('取消安装').count(), 0);
    assert.equal(await page.evaluate(() => window.callbackCount()), 0);
    await button('补齐依赖').click();
    await page.getByText('正在验证 Git 和 Bash', { exact: true }).waitFor();
    await page.evaluate(() => window.finishRepair());
    await tools.getByText(/Git v2\.56\.1.*托管/).waitFor();
    await tools.getByText('Bash v5.3.20').waitFor();
    await tools.getByText(/rg v16\.0\.0.*托管/).waitFor();
    await tools.getByText('fd v10.5.2', { exact: true }).waitFor();
    assert.equal(await button('补齐依赖').count(), 0);
    assert(await button('启动本机 Host').isEnabled());
    assert(await button('一键安装 Pi 内核').isEnabled());
    await page.evaluate(() => window.mountOfflinePi());
    await button('重新检测').click();
    const offlineInstall = button('离线安装 Pi 内核 v1.12.0');
    await offlineInstall.click();
    await page.getByText('Pi 离线包校验失败', { exact: true }).first().waitFor();
    assert.deepEqual(await page.evaluate(() => window.localPiRequest), ['@earendil-works/pi-coding-agent@1.12.0', false]);
    await page.getByText(/高级安装与启动选项/).first().click();
    const spec = page.getByLabel('Pi 内核包与版本', { exact: true }).first();
    await spec.fill('@earendil-works/pi-coding-agent@1.11.0');
    assert.equal(await offlineInstall.count(), 0);
    assert(await button('按指定版本安装 Pi 内核').isEnabled());
    await spec.fill('file:///tmp/not-a-package');
    assert(await button('安装指定版本').isDisabled());
    assert(await page.getByText(/仅支持 @earendil-works/).isVisible());
    await spec.fill('');
    await page.getByText(/使用 npm 全局安装/).first().click();
    await button('全局安装指定版本').click();
    await page.getByText('正在全局安装 Pi 内核', { exact: true }).waitFor();
    assert.equal(await button('取消安装').count(), 0);
    assert(await button('全局安装指定版本').isDisabled());
    await page.evaluate(() => window.finishGlobal());
    await page.getByText(/请将全局命令目录加入 PATH/).first().waitFor();
    await page.getByText(/全局 Pi v1\.4\.0 ·/).first().waitFor();
    assert(await button('全局安装 Pi 内核').isEnabled());
    assert.equal(await page.evaluate(() => window.callbackCount()), 0);
    assert.deepEqual(errors, []);
    console.log('PASS desktop prerequisites, progress across navigation, cancellation, retry and managed tool versions');
  } finally {
    await context.close();
  }
}

export async function checkLocalPairing(browser, origin, listenPort, host) {
  await checkRuntimeSetup(browser, origin);
  const context = await browser.newContext({ viewport: { width: 1160, height: 830 }, locale: 'zh-CN' });
  const directUrl = 'ws://127.0.0.1:' + listenPort + '/ws/direct';
  const base = 'http://127.0.0.1:' + listenPort;
  const original = host.runRpc;
  const checks = [];
  const installs = [];
  const previous = '@mariozechner/pi-coding-agent';
  host.runRpc = async function (req, device) {
    if (req.method === 'host.updatePi') {
      installs.push(req.params.packageSpec);
      return { ok: false, packageSpec: req.params.packageSpec, output: '', error: '测试安装已取消' };
    }
    if (req.method !== 'host.piInfo') return original.call(this, req, device);
    checks.push(req.params?.checkLatest);
    return {
      installed: true, source: 'host', managed: true, currentVersion: '0.73.1',
      packageName: previous, latestVersion: '0.74.0', updateAvailable: true,
      binaryPath: 'C:\\host\\pi-runtime\\node_modules\\.bin\\pi.cmd', checkedAt: new Date().toISOString()
    };
  };
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const errors = [];
    const sockets = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('websocket', ws => sockets.push(ws.url()));
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const response = await fetch(base + '/__local/pair/desktop', { method: 'POST' });
    assert(response.ok);
    const pairing = { ...await response.json(), directUrl };
    await page.addInitScript(({ base, pairing, previous }) => {
      let first = true;
      let stopped = sessionStorage.getItem('testHostStopped') === '1';
      let registryChecked = false;
      window.reportLocalExit = () => { stopped = true; };
      window.__TAURI_INTERNALS__ = {
        transformCallback() { return 1; },
        unregisterCallback() {},
        async invoke(command, args) {
          if (command === 'install_or_update_local_pi') {
            window.testInstall = args.packageSpec;
            return { ok: false, output: '', error: '测试安装已取消' };
          }
          if (command === 'stop_local_host') {
            await new Promise(resolve => { window.finishStop = resolve; });
            stopped = true;
            sessionStorage.setItem('testHostStopped', '1');
            return { running: false };
          }
          if (command === 'start_local_host') {
            window.startPorts ??= [];
            window.startPorts.push(args.port);
            if (window.startPorts.length === 1) throw new Error('测试端口被占用');
            await new Promise(resolve => { window.finishStart = resolve; });
            stopped = false;
            sessionStorage.removeItem('testHostStopped');
            return { running: true, directUrl: base };
          }
          if (stopped && command === 'desktop_env_status') throw new Error('probe unavailable');
          if (command === 'desktop_env_status' && window.startPorts?.length === 2) {
            await new Promise(resolve => { window.finishPostStartProbe = resolve; });
          }
          if (command === 'desktop_pi_latest_version' && !registryChecked) {
            registryChecked = true;
            return new Promise(resolve => { window.finishVersionCheck = resolve; });
          }
          if (command === 'desktop_env_status') return {
            runtimeDir: 'C:\\Local Host', nodeInstalled: true, nodeVersion: '24.0.0', npmInstalled: true,
            hostInstalled: true, hostManaged: true, hostRunning: true, hostDirectUrl: window.otherPort || base,
            hostVersion: '0.1.0', hostBuildId: 'previous-local', bundledHostBuildId: 'new-desktop',
            piInstalled: true, piManaged: true, piPackage: previous, piVersion: '1.11.0',
            piUpdateAvailable: false, checkedAt: new Date().toISOString()
          };
          if (command === 'pair_local_host') {
            if (first) {
              first = false;
              await new Promise(resolve => { window.releaseLocalPair = resolve; });
            }
            return pairing;
          }
          if (command === 'local_host_status') return stopped ? { running: false } : { running: true, directUrl: base };
          return null;
        }
      };
    }, { base, pairing, previous });
    const button = name => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
    const runtime = page.getByText('本机 Host 与 Pi 内核', { exact: true }).first();
    await page.goto(origin);
    await page.getByTitle('展开侧边栏').first().click();
    await button('设置').click();
    await runtime.click();
    await page.getByText('previous-local', { exact: true }).waitFor();
    await page.getByText('new-desktop', { exact: true }).waitFor();
    await page.getByText(/本机 Host 与内置包的构建不同/).waitFor();
    await page.waitForFunction(() => !!window.finishVersionCheck);
    assert(await button('直连本机').isEnabled(), 'npm metadata blocked local connection');
    assert(await button('检查').isDisabled());
    await page.evaluate(() => window.finishVersionCheck('1.12.0'));
    await page.getByText('v1.11.0 → 可更新至 v1.12.0').waitFor();
    await button('更新 Pi 内核至 v1.12.0').click();
    await page.waitForFunction(() => !!window.testInstall);
    const desktopInstall = await page.evaluate(() => window.testInstall);
    console.log('PASS local desktop controls are usable while the npm registry is still pending');
    assert(await button('重新安装内置 Host').isDisabled());
    await button('直连本机').click();
    await page.waitForFunction(() => !!window.releaseLocalPair);
    await button('返回上一页').click();
    await runtime.waitFor();
    await page.evaluate(async () => {
      window.releaseLocalPair();
      // Give the native command, identity lookup and socket constructor a turn.
      await new Promise(resolve => setTimeout(resolve, 250));
    });
    assert.deepEqual(sockets, [], 'a late native result opened a connection after navigation');
    await runtime.click();
    await button('直连本机').click();
    await page.getByText(/已连接宿主机|已连接，部分 Pi 配置读取失败/).first().waitFor();
    assert.deepEqual(sockets, [directUrl]);
    const storedRoute = await page.evaluate(() => JSON.parse(localStorage.getItem('pigo_paired_hosts_v1'))[0].relayUrl);
    assert.equal(storedRoute, directUrl);
    assert.deepEqual(checks, [], 'probing Pi without an open local settings page');
    if (!await button('设置').isVisible()) await page.getByTitle('展开侧边栏').first().click();
    await button('设置').click();
    await runtime.click();
    const selected = page.getByText('本机 Host 的新会话使用 Pi v0.73.1', { exact: true });
    await selected.waitFor();
    assert(checks.length && checks.every(flag => flag === false), 'loading local Pi should not request npm');
    await page.evaluate(() => { window.otherPort = 'http://127.0.0.1:1'; });
    await button('检查').click();
    await selected.waitFor({ state: 'hidden' });
    await page.evaluate(() => { window.otherPort = undefined; });
    await button('检查').click();
    await selected.waitFor();
    await button('管理宿主机 Pi 内核').click();
    await page.getByText('Pi v0.73.1', { exact: true }).waitFor();
    await page.getByText(/Host 托管.*pi-runtime/).waitFor();
    await button('更新 Pi 内核至 v0.74.0').click();
    await page.getByText('测试安装已取消', { exact: true }).first().waitFor();
    await button('自定义包源 / 指定版本').click();
    const pin = '@earendil-works/pi-coding-agent@1.11.0';
    const packageField = page.getByLabel('Pi 内核包与版本', { exact: true }).first();
    assert.equal(await packageField.inputValue(), previous + '@latest');
    await packageField.fill('@unknown/package');
    assert(await button('安装指定版本').isDisabled());
    await packageField.fill(pin);
    await button('安装指定版本').click();
    await page.waitForFunction(() => !document.body.innerText.includes('安装中…'));
    assert.deepEqual([desktopInstall, ...installs], [previous + '@latest', previous + '@latest', pin]);
    console.log('PASS desktop and Host update the detected Pi package and respect explicit pins');
    await button('返回上一页').click();
    await runtime.click();
    await selected.waitFor();
    await button('停止 Host').click();
    await page.waitForFunction(() => !!window.finishStop);
    assert(await button('直连本机').isDisabled());
    assert(await button('停止 Host').isDisabled());
    assert.equal(await button('停止 Host').getAttribute('aria-busy'), 'true');
    await page.evaluate(() => window.finishStop());
    await button('启动本机 Host').waitFor();
    assert(!await selected.isVisible(), 'stopped Host reported stale runtime');
    assert(await button('启动本机 Host').isEnabled(), 'a failed probe blocked restart');
    console.log('PASS cancelled local pairing, native settings direct Host channel and stop with a failed environment probe');
    await page.reload();
    await button('启动并重连').waitFor();
    assert.deepEqual(sockets, [directUrl], 'stopped Host was contacted before manual start');
    assert.equal(await button('输入 8 位配对码连接宿主机').count(), 0);
    await button('启动并重连').click();
    await page.getByRole('alert').filter({ hasText: '测试端口被占用' }).first().waitFor();
    await button('启动并重连').click();
    await page.waitForFunction(() => !!window.finishStart);
    assert(await button('正在启动…').isDisabled());
    assert.deepEqual(await page.evaluate(() => window.startPorts), [listenPort, listenPort]);
    await page.evaluate(() => window.finishStart());
    await page.getByText(/已连接宿主机|已连接，部分 Pi 配置读取失败/).first().waitFor();
    assert.deepEqual(sockets, [directUrl, directUrl]);
    await page.evaluate(() => window.finishPostStartProbe());
    console.log('PASS desktop welcome starts the saved port on demand and reconnects without pairing again');
    const dropChannel = () => {
      assert.equal(host.directWss.clients.size, 1);
      [...host.directWss.clients][0].terminate();
    };
    // A transient socket failure should still recover without user action.
    dropChannel();
    await button('重新连接').waitFor();
    await button('重新连接').waitFor({ state: 'hidden' });
    assert.equal(sockets.length, 3);
    await page.evaluate(() => window.reportLocalExit());
    dropChannel();
    await button('启动并重连').waitFor();
    await page.waitForTimeout(1200); // Longer than the first retry delay.
    assert.equal(sockets.length, 3, 'repeated connection attempts after confirmed process exit');
    assert.deepEqual(errors, []);
    console.log('PASS desktop retries transient socket failures and pauses after the managed process exits');
  } finally {
    host.runRpc = original;
    await context.close();
  }
}
