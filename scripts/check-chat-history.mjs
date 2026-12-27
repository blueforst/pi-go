// Exercise retained Pi transcripts through the actual browser, Host, and Relay.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

function writeTranscript(file) {
  const rows = [];
  const msg = (role, content, extra = {}) => rows.push(JSON.stringify({
    type: 'message', id: 'msg-' + rows.length, timestamp: new Date().toISOString(), message: { role, content, ...extra }
  }));
  for (let i = 1; i <= 26; i++) {
    msg('user', '聊天记录回归 ' + i);
    msg('assistant', Array.from({ length: 8 }, (_, j) => '历史段落 ' + i + '.' + j).join('\n\n'));
  }
  msg('user', '查看步骤和代码');
  msg('assistant', [{ type: 'thinking', thinking: 'history-test-note' }]);
  for (let i = 0; i < 27; i++) {
    const id = 'read-' + i;
    msg('assistant', [{ type: 'toolCall', id, name: 'read', arguments: { path: id + '.ts' } }],
      i === 0 ? { usage: { input: 60, output: 20, cacheRead: 40, cost: { total: 0.01 } } } : {});
    msg('toolResult', [{ type: 'text', text: 'value-from-' + i }], { toolName: 'read', toolCallId: id });
  }
  msg('assistant', '检查完成\n\n```js\nconst values = [' + '1,'.repeat(13000) + '];\n```',
    { usage: { input: 50, output: 20, cacheRead: 40, cacheWrite: 10, cost: { total: 0.02 } } });
  appendFileSync(file, rows.join('\n') + '\n');
}

function writeReply(file, title, reply) {
  const messages = [{ role: 'user', content: title }, { role: 'assistant', content: reply }];
  appendFileSync(file, messages.map((message, i) => JSON.stringify({
    type: 'message', id: 'reply-' + i, timestamp: new Date().toISOString(), message
  })).join('\n') + '\n');
  return reply;
}

function writeTable(file, count) {
  const rows = Array.from({ length: count }, (_, i) => '| ' + (i + 1) + ' | **项目 ' + (i + 1) + '** | OK | `v1` | 42 |');
  return writeReply(file, '表格分页检查', ['| 序号 | 项目名称 | 状态 | 版本 | 数值 |', '|---|---|---|---|---|', ...rows].join('\n'));
}

function writeLegacyHistory(file) {
  const rows = [];
  for (let i = 1; i <= 76; i++) {
    for (const [role, content] of [['user', '滚动位置检查 ' + i], ['assistant', '第 ' + i + ' 轮回复']]) {
      rows.push(JSON.stringify({ type: 'message', timestamp: new Date().toISOString(), message: { role, content } }));
    }
  }
  appendFileSync(file, rows.join('\n') + '\n');
}

async function checkFollow(page, host, sessionId, width) {
  await page.locator('.dsh-session-tile').getByText(/滚动位置检查/).first().click();
  const scroll = page.locator('[data-chat-scroll]');
  const last = scroll.locator('[data-turn-id]').last();
  const button = name => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
  const atBottom = async () => {
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-chat-scroll]');
      return el && el.scrollHeight - el.clientHeight - el.scrollTop <= 2;
    });
  };
  await last.getByText('第 76 轮回复').waitFor();
  await atBottom();
  for (let i = 1; i <= 4; i++) {
    const text = '连续发送 ' + i;
    await page.locator('textarea.dsh-composer-input').fill(text);
    await button('发送').click();
    await last.locator('code').getByText(text, { exact: true }).first().waitFor();
    await atBottom();
  }

  // Cross a full tail page while the reader is several turns above the end.
  await scroll.evaluate(el => { el.scrollTop -= 900; });
  await button('回到底部').waitFor();
  const anchor = await scroll.evaluate(el => {
    const y = el.getBoundingClientRect().top + 200;
    const row = [...el.querySelectorAll('[data-turn-id]')].find(r => r.getBoundingClientRect().bottom > y);
    return { id: row.dataset.turnId, top: row.getBoundingClientRect().top };
  });
  for (let i = 1; i <= 43; i++) {
    await host.dispatchRpc({
      method: 'sessions.prompt', id: randomUUID(), operationId: randomUUID(),
      params: { sessionId, text: '跨设备发送 ' + i }
    }, 'history-peer');
  }
  await button('回到最新对话').waitFor();
  const row = scroll.locator('[data-turn-id="' + anchor.id + '"]');
  const drift = await row.evaluate((el, top) => Math.abs(el.getBoundingClientRect().top - top), anchor.top);
  assert(drift < 3, 'remote turns shifted the reading position by ' + drift);
  const before = await scroll.locator('[data-turn-id]').count();
  await scroll.evaluate(el => { el.scrollTop += 500; });
  await scroll.locator('.dsh-user-bubble').filter({ hasText: /^跨设备发送 1$/ }).waitFor();
  assert.equal(await scroll.locator('[data-turn-id]').count(), before + 40);
  await button('回到最新对话').click();
  await last.locator('.dsh-user-bubble').filter({ hasText: /^跨设备发送 43$/ }).waitFor();
  await atBottom();
  console.log('PASS', width + 'px live follow, 43 remote turns, reading position, forward page and jump to latest');
}

async function checkList(page, width, count) {
  const tile = page.locator('.dsh-session-tile').filter({ hasText: '列表分页检查' }).first();
  await tile.waitFor();
  const started = Date.now();
  await tile.getByText(/列表分页检查/).first().click();
  const turn = page.locator('[data-chat-scroll] [data-turn-id]').last();
  const items = turn.locator('ol li');
  await items.first().waitFor();
  const { mounted, nodes } = await turn.evaluate(async el => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { mounted: el.querySelectorAll('ol li').length, nodes: el.querySelectorAll('*').length };
  });
  console.log(width, 'px', count, 'list rows,', mounted, 'mounted,', nodes, 'elements,', Date.now() - started, 'ms');
  assert(mounted > 0 && mounted <= 100 && nodes < 1200);
  await turn.getByRole('navigation', { name: '回答列表' }).getByRole('button', { name: '下一页' }).click();
  await items.first().getByText('项目 ' + (mounted + 1), { exact: true }).waitFor();
  const search = turn.getByRole('searchbox', { name: '筛选回答列表' });
  await search.fill('项目 ' + count);
  await items.first().getByText('项目 ' + count, { exact: true }).waitFor();
  assert.equal(await items.count(), 1);
  assert.equal(await items.first().evaluate(li => li.value), count);
  assert(await turn.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  if (process.env.PI_GO_SCREENSHOTS) {
    await search.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(process.env.PI_GO_SCREENSHOTS, 'conversation-list-' + width + '.png') });
  }
  await search.fill('');
  await items.first().getByText('项目 ' + (mounted + 1), { exact: true }).waitFor();
}

async function checkTable(page, width, count, original) {
  const tile = page.locator('.dsh-session-tile').filter({ hasText: '表格分页检查' }).first();
  await tile.waitFor();
  const started = Date.now();
  await tile.getByText(/表格分页检查/).first().click();
  const turn = page.locator('[data-chat-scroll] [data-turn-id]').last();
  const table = turn.locator('table');
  await table.waitFor({ timeout: 20000 });
  const { mounted, nodes } = await turn.evaluate(async el => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { mounted: el.querySelectorAll('tbody tr').length, nodes: el.querySelectorAll('*').length };
  });
  console.log(width, 'px', count, 'table rows,', mounted, 'mounted,', nodes, 'elements,', Date.now() - started, 'ms');
  assert(mounted > 0 && mounted <= 60 && nodes < 1200, 'the entire large table was mounted');
  const nav = turn.getByRole('navigation', { name: '回答表格' });
  const jump = nav.getByRole('textbox', { name: '跳转到页码' });
  await table.getByText('项目 1', { exact: true }).waitFor();
  assert(await table.evaluate(el => {
    const viewport = el.parentElement;
    const header = el.tHead;
    const top = header.getBoundingClientRect().top;
    viewport.scrollTop = viewport.scrollHeight;
    return viewport.scrollTop > 0 && Math.abs(header.getBoundingClientRect().top - top) < 1;
  }), 'the header should stay visible when scrolling through a page');
  await nav.getByRole('button', { name: '下一页' }).click();
  await table.getByText('项目 ' + (mounted + 1), { exact: true }).waitFor();
  assert.equal(await table.evaluate(el => el.parentElement.scrollTop), 0);
  await jump.fill(String(Math.ceil(count / mounted)));
  await jump.press('Enter');
  await table.getByText('项目 ' + count, { exact: true }).waitFor();
  assert(await nav.getByRole('button', { name: '下一页' }).isDisabled());
  assert(await turn.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  const search = turn.getByRole('searchbox', { name: '筛选回答表格' });
  await search.fill('no matching row');
  await turn.getByText('没有匹配项').waitFor();
  await search.fill('ok');
  await table.getByText('项目 1', { exact: true }).waitFor();
  await search.fill('项目 78');
  await table.getByText('项目 78', { exact: true }).waitFor();
  assert.equal(await table.locator('tbody tr').first().getAttribute('aria-rowindex'), '79');
  await search.fill('');
  await table.getByText('项目 ' + count, { exact: true }).waitFor();
  if (process.env.PI_GO_SCREENSHOTS) {
    mkdirSync(process.env.PI_GO_SCREENSHOTS, { recursive: true });
    await nav.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(process.env.PI_GO_SCREENSHOTS, 'conversation-table-' + width + '.png') });
  }
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: async text => { window.copiedTable = text; } }
  }));
  await turn.getByRole('button', { name: '复制回答', exact: true }).click();
  assert(await page.evaluate(expected => window.copiedTable === expected, original), 'copy must include the entire table');
  await page.evaluate(() => { delete navigator.clipboard; delete window.copiedTable; });
}

function writeFileChanges(file, count) {
  const calls = Array.from({ length: count + 1 }, (_, i) => ({
    type: 'toolCall', id: 'write-' + i, name: 'write',
    arguments: { path: 'C:\\项目\\src\\file-' + i + '.ts', content: 'export {}' }
  }));
  const messages = [
    { role: 'user', content: '批量改动记录' },
    { role: 'assistant', content: calls },
    ...calls.map((call, i) => ({
      role: 'toolResult', toolName: 'write', toolCallId: call.id, isError: i === count, content: 'finished'
    })),
    { role: 'assistant', content: '写入完成' }
  ];
  appendFileSync(file, messages.map((message, i) => JSON.stringify({
    type: 'message', id: 'change-' + i, timestamp: new Date().toISOString(), message
  })).join('\n') + '\n');
}

async function checkFileChanges(page, width, count) {
  const tile = page.locator('.dsh-session-tile').filter({ hasText: '批量改动记录' }).first();
  const started = Date.now();
  await tile.getByText(/批量改动记录/).first().click();
  const row = page.locator('[data-chat-scroll] [data-turn-id]').last();
  await row.getByText('改动了 ' + count + ' 个文件', { exact: true }).waitFor();
  const mounted = await row.getByRole('button').filter({ hasText: /file-\d+\.ts/ }).count();
  console.log(width, 'px', count, 'changes,', mounted, 'file buttons,', Date.now() - started, 'ms');
  assert(mounted > 0 && mounted <= 8, 'the whole file list was mounted');
  if (width > 800) {
    await page.getByTitle('查看改动文件').getByText(String(count), { exact: true }).waitFor();
    await page.getByText(count + ' 个', { exact: true }).waitFor();
  }
  const nav = row.getByRole('navigation', { name: '本轮改动文件' });
  if (process.env.PI_GO_SCREENSHOTS) {
    mkdirSync(process.env.PI_GO_SCREENSHOTS, { recursive: true });
    await nav.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(process.env.PI_GO_SCREENSHOTS, `conversation-changes-${width}.png`) });
  }
  await nav.getByRole('button', { name: '下一页' }).click();
  await row.getByText('file-8.ts', { exact: true }).waitFor();
  const jump = nav.getByRole('textbox', { name: '跳转到页码' });
  await jump.fill(String(Math.ceil(count / 8)));
  await jump.press('Enter');
  await row.getByText('file-' + (count - 1) + '.ts', { exact: true }).waitFor();
  assert(await nav.getByRole('button', { name: '下一页' }).isDisabled());
  assert.equal(await row.getByText('file-' + count + '.ts', { exact: true }).count(), 0);
  assert(await row.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
}

export async function checkChatHistory(browser, host, width, until) {
  const id = 'chat-history-' + width;
  const file = host.indexer.createSessionFile(id, host.store.listWorkspaces()[0].path);
  writeTranscript(file);
  const followFile = host.indexer.createSessionFile(id + '-follow', host.store.listWorkspaces()[0].path);
  writeLegacyHistory(followFile);
  const changeFile = host.indexer.createSessionFile(id + '-changes', host.store.listWorkspaces()[0].path);
  const count = process.argv.includes('--large') ? 1603 : 67;
  writeFileChanges(changeFile, count);
  const tableFile = host.indexer.createSessionFile(id + '-table', host.store.listWorkspaces()[0].path);
  const tableRows = process.argv.includes('--large') ? 4097 : 83;
  const table = writeTable(tableFile, tableRows);
  const listFile = host.indexer.createSessionFile(id + '-list', host.store.listWorkspaces()[0].path);
  writeReply(listFile, '列表分页检查',
    Array.from({ length: tableRows }, (_, i) => (i + 1) + '. **项目 ' + (i + 1) + '** | OK | `v1` | 42').join('\n'));
  const context = await browser.newContext({ viewport: { width, height: 810 }, reducedMotion: 'reduce', locale: 'zh-CN' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const { pairLink } = host.startPairWindow(90);
  page.setDefaultTimeout(8000);
  const dispatch = host.dispatchRpc;
  const legacy = width < 700;
  let usageReply;
  host.dispatchRpc = async function (request, ...rest) {
    if (request.method !== 'sessions.tree' || request.params.sessionId !== id) {
      return dispatch.call(this, request, ...rest);
    }
    // An older Host accepts the request but still returns a full tree.
    const req = legacy ? { ...request, params: { sessionId: id } } : request;
    const result = await dispatch.call(this, req, ...rest);
    usageReply = { requested: request.params.summaryOnly, nodes: result.nodes.length, total: result.usage.totalTokens };
    return result;
  };
  try {
    const origin = new URL(pairLink).origin;
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(pairLink);
    await page.getByRole('button', { name: '连接并绑定宿主机' }).click();
    await page.getByText(/已连接宿主机|已连接，部分 Pi 配置读取失败/).first().waitFor();
    if (width < 700) await page.getByTitle('展开侧边栏').first().click();
    await checkFollow(page, host, id + '-follow', width);
    if (width < 700) await page.getByTitle('展开侧边栏').first().click();
    await checkTable(page, width, tableRows, table);
    if (width < 700) await page.getByTitle('展开侧边栏').first().click();
    await checkList(page, width, tableRows);
    if (width < 700) await page.getByTitle('展开侧边栏').first().click();
    await checkFileChanges(page, width, count);
    if (width < 700) await page.getByTitle('展开侧边栏').first().click();
    const tile = page.locator('.dsh-session-tile').filter({ hasText: '聊天记录回归' }).first();
    await tile.hover();
    const more = tile.getByTitle('更多操作');
    await more.click();
    const menu = page.getByRole('menu', { name: '对话操作' });
    await menu.getByRole('menuitem', { name: '删除会话' }).click();
    await menu.getByText('再次点击确认删除').waitFor();
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    assert(await more.evaluate(el => el === document.activeElement), 'focus should return to the menu button');
    await more.click();
    await menu.getByText('删除会话', { exact: true }).waitFor();
    await menu.getByText('重命名').click();
    const rename = page.locator('.dsh-session-tile input').first();
    await rename.fill('候选词');
    const composing = await rename.evaluate(input => ['Enter', 'Escape'].flatMap(key =>
      [{ isComposing: true }, { keyCode: 229 }].map(props => input.dispatchEvent(new KeyboardEvent('keydown', {
        key, bubbles: true, cancelable: true, ...props
      })))
    ));
    assert(composing.every(Boolean), 'renaming must not interpret IME confirmation or cancellation');
    assert.equal(await rename.inputValue(), '候选词');
    await rename.press('Escape');
    await tile.getByText(/聊天记录回归/).first().click();

    const scroll = page.locator('[data-chat-scroll]');
    const last = scroll.locator('[data-turn-id]').last();
    await last.getByText('检查完成', { exact: true }).waitFor();
    assert(await last.locator('.dsh-code-pre span').count() < 10, 'dense code should fall back to plain text');
    await last.getByRole('button', { name: /已思考/ }).click();
    await last.getByText('history-test-note').waitFor();
    const steps = last.getByRole('button', { name: /已完成.*27 步/ });
    if (await steps.getAttribute('aria-expanded') !== 'true') await steps.click();
    await last.getByText(/展开更早/).click();
    const tools = last.locator('.dsh-step-item');
    assert.equal(await tools.count(), 27);
    await tools.last().getByRole('button').first().click();
    await tools.last().getByText(/value-from-26/).first().waitFor();
    await page.evaluate(() => document.activeElement?.blur());
    await scroll.evaluate(el => { el.scrollTop = 0; });
    await page.waitForFunction(() =>
      [...document.querySelectorAll('[data-chat-scroll] [data-turn-id]')].at(-1)?.getAttribute('aria-hidden') === 'true');
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await tools.last().getByText(/value-from-26/).first().waitFor();
    assert.equal(await tools.count(), 27);
    assert.equal(await last.getByRole('button', { name: /已思考/ }).getAttribute('aria-expanded'), 'true');
    assert(await scroll.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'transcript overflows horizontally');
    const totals = last.getByTitle(/2 次模型调用，共 240 Token，输入 110，输出 40，缓存读取 80，缓存写入 10/);
    await totals.click();
    await page.getByText('会话累计用量', { exact: true }).waitFor();
    await until(() => usageReply, 'cumulative session usage');
    assert.equal(usageReply.requested, true);
    assert.equal(usageReply.total, 240);
    assert.equal(usageReply.nodes === 0, !legacy);
    await page.getByText('240 Token', { exact: true }).waitFor();
    await page.getByText('40%', { exact: true }).first().waitFor();
    await page.getByRole('button', { name: '上下文', exact: true }).filter({ visible: true }).first().click();
    await page.getByText(/^100 \/ .*剩/).first().waitFor();
    const panel = page.getByRole('complementary', { name: '对话侧栏' });
    await panel.getByRole('button', { name: '轨迹', exact: true }).click();
    const trajectory = panel.getByRole('region', { name: '工具执行轨迹' });
    const group = trajectory.getByRole('button', { name: /#27.*查看步骤和代码.*27 步/ });
    await group.waitFor();
    assert.equal(await trajectory.getByRole('listitem').count(), 27);
    assert.equal(await trajectory.locator('pre').count(), 0);
    await trajectory.getByRole('listitem').last().getByRole('button').click();
    await trajectory.locator('pre').filter({ hasText: 'value-from-26' }).waitFor();
    await group.click();
    assert.equal(await trajectory.locator('li,pre').count(), 0);
    await group.click();
    await trajectory.locator('pre').filter({ hasText: 'value-from-26' }).waitFor();
    assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'inspector overflows horizontally');
    assert.deepEqual(errors, []);
    console.log('PASS', width + 'px sidebar cancel, 27 tools, dense code, offscreen history and restored expansion');
  } catch (err) {
    console.error('History view failed at', width, (await page.locator('body').innerText()).slice(-360));
    throw err;
  } finally {
    host.dispatchRpc = dispatch;
    await context.close();
    unlinkSync(listFile);
    unlinkSync(tableFile);
    unlinkSync(changeFile);
    unlinkSync(followFile);
    unlinkSync(file);
  }
}
