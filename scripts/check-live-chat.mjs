// Optional Chromium → Relay → Host → real Pi → local streaming fixture check.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { png } from './fixtures/attachment-model.mjs';
import { selectExistingWorkspace } from './check-directory-picker.mjs';

async function checkOverview(page, button) {
  if (!await button('概览').isVisible()) await button('打开对话概览与详情').click();
  await button('概览').click();
  await button('复制会话 ID').click();
  await page.getByText('已复制会话 ID', { exact: true }).first().waitFor();
  const id = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(id, /^sess-[\w-]+$/);
  await page.evaluate(() => navigator.clipboard.writeText(''));

  await button('自定义概览组件').click();
  const list = page.getByRole('region', { name: '已启用组件' }).locator('.inspector-widgets');
  const rows = list.locator('[data-widget]');
  await rows.first().waitFor();
  const ids = () => rows.evaluateAll(els => els.map(el => el.dataset.widget));
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('pigo_overview_widgets_v1') || 'null'));
  const before = await ids();
  const original = await saved();
  assert.deepEqual(before.slice(0, 2), ['session-summary', 'context-window']);
  const swapped = [before[1], before[0], ...before.slice(2)];
  const drag = async () => {
    const grip = await rows.first().locator('[data-grip]').boundingBox();
    const next = await rows.nth(1).boundingBox();
    const x = grip.x + grip.width / 2;
    await page.mouse.move(x, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, next.y + next.height / 2 + 6, { steps: 8 });
    await rows.nth(1).locator('[data-grip][aria-label*="会话概览"]').waitFor();
    assert.deepEqual(await ids(), swapped);
    assert.deepEqual(await saved(), original);
  };
  await drag();
  await list.dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'mouse', bubbles: true });
  await page.mouse.up();
  assert.deepEqual(await ids(), before);
  assert.deepEqual(await saved(), original);
  await drag();
  await page.mouse.up();
  assert.deepEqual(await saved(), swapped);
  assert.equal(await list.locator('[data-dragging]').count(), 0);
  await button('拖动调整 会话概览 顺序').press('ArrowUp');
  assert.deepEqual(await saved(), before);
  await button('移除 会话概览').click();
  assert.deepEqual(await ids(), before.slice(1));
  await button('添加 会话概览').click();
  assert.deepEqual(await ids(), [...before.slice(1), before[0]]);
  await button('恢复默认概览布局').click();
  assert.deepEqual(await ids(), before);
  assert.equal(await saved(), null);
  await button('完成').click();
  await button('收起右侧栏').click();
  return id;
}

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
  const { requests, toolNames } = fixture;
  const setTools = toolsEnabled => host.dispatchRpc({
    id: randomUUID(), method: 'piSettings.updateHostOverride', params: {
      overrideEnabled: true, profile: { toolsEnabled, enabledTools: ['read'], offline: true }
    }
  });
  try {
    const { pairLink } = host.startPairWindow(90);
    const origin = new URL(pairLink).origin;
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(pairLink);
    await button('连接并绑定宿主机').click();
    await connected();
    await selectExistingWorkspace(page, workspace);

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
    assert(toolNames[2].includes('write'));
    const changed = await setTools(false);
    assert.equal(changed.activeRunningWorkers, 1);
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
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    const inspectorId = await checkOverview(page, button);
    assert.equal(await editor.inputValue(), '尚未发送的下一条草稿');
    console.log('PASS', width + 'px overview controls, pointer cancel, drop, keyboard, restore and draft');

    if (!await button('设置').isVisible()) await page.getByTitle('展开侧边栏').first().click();
    await button('设置').click();
    await page.getByText('使用统计', { exact: true }).first().click();
    const summary = page.getByRole('region', { name: '用量汇总' });
    await summary.getByText('360', { exact: true }).waitFor();
    await summary.getByText('2 轮 · 1 会话', { exact: true }).waitFor();
    await button('精确数值').click();
    await summary.getByText('$0.00072', { exact: true }).waitFor();
    console.log('PASS', width + 'px real Pi: text + image, tool read, midstream reconnect, draft, 3 calls, 360 tokens, $0.00072');

    await page.keyboard.press('Escape');
    await button('关闭设置').click();
    // Verify the actual tool list on the same chat, including after the
    // transcript has recorded a turn with no tools.
    const nextTurn = async text => {
      const index = requests.length;
      await editor.fill(text);
      await editor.press('Enter');
      await until(() => requests.length > index && !host.pool.busyWorkerCount, 'updated Pi tools');
      assert.equal(requests.length, index + 1);
      assert(JSON.stringify(requests[index]).includes('before-break-after-reconnect'));
      return toolNames[index];
    };
    assert.deepEqual(await nextTurn('纯对话'), []);
    await setTools(true);
    const enabled = await nextTurn('只读模式');
    assert(enabled.includes('read') && enabled.includes('read_session'));
    assert(!enabled.some(tool => ['write', 'edit', 'bash'].includes(tool)));
    console.log('PASS', width + 'px in-flight profile change, no tools, then read-only on the same session');

    // A copied ID stays plain text. The model must request history through Pi.
    if (!await button('新对话').isVisible()) await page.getByTitle('展开侧边栏').first().click();
    await page.locator('.dsh-session-tile[data-active="true"]').filter({ has: page.getByTitle('更多操作') }).first().hover();
    await page.getByRole('button', { name: /^更多操作「/ }).first().click();
    await page.getByRole('menuitem', { name: '复制会话 ID' }).click();
    const id = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(id, inspectorId);
    assert.match(id, /^sess-[\w-]+$/);
    assert(host.indexer.findSessionFile(id));
    await button('新对话').click();
    const paste = () => editor.press(process.platform === 'darwin' ? 'Meta+v' : 'Control+v');
    const read = async prefix => {
      const index = requests.length;
      await editor.fill(prefix);
      await paste();
      assert.equal(await editor.inputValue(), prefix + id);
      await editor.press('Enter');
      await until(() => requests.length >= index + 1 && !host.pool.busyWorkerCount, 'session tool response');
      const user = requests[index].filter(m => m.role === 'user').at(-1).content;
      assert.equal(typeof user === 'string' ? user : user.map(p => p.text).join(''), prefix + id);
      if (!prefix) assert(!JSON.stringify(requests[index]).includes('中断后继续'));
      const result = JSON.stringify(requests[index + 1]?.at(-1)?.content ?? 'missing tool result');
      assert.equal(requests[index + 1]?.at(-1)?.role, 'tool', result);
      assert(result.includes('读取附件') && result.includes('中断后继续') && result.includes('before-break-after-reconnect'), result);
      assert(!result.includes(marker) && !result.includes(png) && !result.includes('读一下 & 100%'));
      assert.equal(requests.length, index + 2);
    };
    await read('');
    await page.reload();
    await connected();
    if (!await button('新对话').isVisible()) await page.getByTitle('展开侧边栏').first().click();
    await page.locator('.dsh-session-tile').getByText(id, { exact: true }).first().click();
    await page.locator('main .dsh-user-bubble').filter({ hasText: id }).first().waitFor();
    assert.equal(await page.locator('main .dsh-user-bubble').count(), 1);
    await read('请接着这个会话做 ');
    console.log('PASS', width + 'px plain session IDs, read_session in new and existing chats, reload and privacy');
    assert.deepEqual(errors, []);
    assert.deepEqual(readdirSync(workspace.path), [], 'upload wrote into workspace');
  } finally {
    fixture.release();
    await context.close();
  }
}
