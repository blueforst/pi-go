// Optional Chromium → Relay → Host → real Pi → local streaming fixture check.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { png } from './fixtures/attachment-model.mjs';

export async function checkLiveChat({ browser, host, relay, width, until, fixture, workspace }) {
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width, height: 920 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const button = name => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
  const connected = () => page.getByText(/已连接宿主机|已连接，部分 Pi 配置读取失败/).first().waitFor();
  const editor = page.locator('textarea.dsh-composer-input');
  const marker = '附件内容 ' + randomUUID();
  const { requests } = fixture;
  try {
    const { pairLink } = host.startPairWindow(90);
    const origin = new URL(pairLink).origin;
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(pairLink);
    await button('连接并绑定宿主机').click();
    await connected();
    await button('选择工作区目录').click();
    const picker = page.getByRole('dialog');
    await picker.getByTitle(workspace.path, { exact: true }).click();
    await picker.waitFor({ state: 'hidden' });

    const chooser = page.waitForEvent('filechooser');
    await button('添加附件').click();
    await (await chooser).setFiles([
      { name: '读一下 & 100%.txt', mimeType: 'text/plain', buffer: Buffer.from(marker + '\n' + 'z'.repeat(320_000)) },
      { name: '截图.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') }
    ]);
    await editor.fill('读取附件');
    await editor.press('Enter');
    await page.getByText('received', { exact: true }).first().waitFor();
    await page.getByTitle(/2 次模型调用，共 240 Token/).first().waitFor();
    await until(() => !host.pool.busyWorkerCount, 'first Pi turn to settle');
    assert.equal(requests.length, 2);
    assert(requests[1].some(m => m.role === 'tool' && JSON.stringify(m.content).includes(marker)), 'missing tool result');
    assert(JSON.stringify(requests[0]).includes(png), 'missing attached image');

    // Stop the model between two chunks, then terminate the actual Relay client.
    await editor.fill('中断后继续');
    await editor.press('Enter');
    await page.getByText('before-break', { exact: true }).first().waitFor();
    await editor.fill('尚未发送的下一条草稿');
    const previous = [...relay.clients][0].ws;
    previous.terminate();
    await until(() => relay.clients.size === 1 && [...relay.clients][0].ws !== previous && host.peers.size === 1, 'resume');
    await connected();
    assert.equal(await editor.inputValue(), '尚未发送的下一条草稿');
    fixture.release();
    await page.getByText('before-break-after-reconnect', { exact: true }).first().waitFor();
    await page.getByTitle(/1 次模型调用，共 120 Token/).first().waitFor();
    await until(() => !host.pool.busyWorkerCount, 'second Pi turn to settle');
    assert.equal(requests.length, 3);
    assert.equal(await editor.inputValue(), '尚未发送的下一条草稿');

    if (!await button('设置').isVisible()) await page.getByTitle('展开侧边栏').first().click();
    await button('设置').click();
    await page.getByText('使用统计', { exact: true }).first().click();
    const summary = page.getByRole('region', { name: '用量汇总' });
    await summary.getByText('360', { exact: true }).waitFor();
    await summary.getByText('2 轮 · 1 会话', { exact: true }).waitFor();
    await button('精确数值').click();
    await summary.getByText('$0.00072', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    assert.deepEqual(readdirSync(workspace.path), [], 'upload wrote into workspace');
    console.log('PASS', width + 'px real Pi: text + image, tool read, midstream reconnect, draft, 3 calls, 360 tokens, $0.00072');
  } finally {
    fixture.release();
    await context.close();
  }
}
