// Exercise the desktop-only settings in Chromium. Only the Tauri command
// bridge is simulated. The pairing code and encrypted channel use a real Host.
import assert from 'node:assert/strict';

export async function checkLocalPairing(browser, origin, listenPort) {
  const context = await browser.newContext({ viewport: { width: 1160, height: 830 }, locale: 'zh-CN' });
  const directUrl = 'ws://127.0.0.1:' + listenPort + '/ws/direct';
  const base = 'http://127.0.0.1:' + listenPort;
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
    await page.addInitScript(({ base, pairing }) => {
      let first = true;
      let stopped = false;
      window.__TAURI_INTERNALS__ = {
        async invoke(command) {
          if (command === 'stop_local_host') {
            await new Promise(resolve => { window.finishStop = resolve; });
            stopped = true;
            return { running: false };
          }
          if (stopped && command === 'desktop_env_status') throw new Error('probe unavailable');
          if (command === 'desktop_env_status') return {
            runtimeDir: 'C:\\Local Host', nodeInstalled: true, nodeVersion: '24.0.0', npmInstalled: true,
            hostInstalled: true, hostManaged: true, hostRunning: true, hostDirectUrl: base,
            hostVersion: '0.1.0', hostBuildId: 'previous-local', bundledHostBuildId: 'new-desktop',
            piInstalled: true, piManaged: true, piPackage: '@earendil-works/pi-coding-agent', piVersion: '1.11.0',
            piUpdateAvailable: false, checkedAt: new Date().toISOString()
          };
          if (command === 'pair_local_host') {
            if (first) {
              first = false;
              await new Promise(resolve => { window.releaseLocalPair = resolve; });
            }
            return pairing;
          }
          if (command === 'local_host_status') return { running: true, directUrl: base };
          return null;
        }
      };
    }, { base, pairing });
    const button = name => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
    const runtime = page.getByText('本机 Host 与 Pi 内核', { exact: true }).first();
    await page.goto(origin);
    await page.getByTitle('展开侧边栏').first().click();
    await button('设置').click();
    await runtime.click();
    await page.getByText('previous-local', { exact: true }).waitFor();
    await page.getByText('new-desktop', { exact: true }).waitFor();
    await page.getByText(/本机 Host 与内置包的构建不同/).waitFor();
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
    if (!await button('设置').isVisible()) await page.getByTitle('展开侧边栏').first().click();
    await button('设置').click();
    await runtime.click();
    await button('停止 Host').click();
    await page.waitForFunction(() => !!window.finishStop);
    assert(await button('直连本机').isDisabled());
    assert(await button('停止 Host').isDisabled());
    await page.evaluate(() => window.finishStop());
    await button('启动本机 Host').waitFor();
    assert(await button('启动本机 Host').isEnabled(), 'a failed probe blocked restart');
    assert.deepEqual(errors, []);
    console.log('PASS cancelled local pairing, native settings direct Host channel and stop with a failed environment probe');
  } finally {
    await context.close();
  }
}
