// Use real encrypted RPCs to an isolated Host. All figures are test fixtures.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

function sampleHistory() {
  const models = [
    ['OpenCode Go', 'GLM-5.1'], ['OpenCode Go', 'DeepSeek V4 Flash'], ['OpenAI', 'GPT-5.4'],
    ['Anthropic', 'Claude Sonnet 4.6'], ['Local', 'local-model-with-an-extra-long-name-for-mobile-layout']
  ];
  // A small active week with idle stretches, plus a denser month with
  // overlapping series, an unpriced model and very long labels.
  const recent = [
    [110, 635, 984, 1613, 1500, 304, 1430],
    [192, 1276, 0, 0, 490, 52, 0],
    [0, 0, 0, 0, 35, 0, 385]
  ];
  const rows = [];
  let monthly = 0;
  let today = 0;
  for (let day = 365; day >= 0; day--) {
    if (day > 37 || (day > 6 && day % 7 === 2)) continue;
    const date = new Date();
    date.setDate(date.getDate() - day);
    const point = (idx, role, extra) => {
      date.setHours(9 + idx, 22, 0, 0);
      rows.push(JSON.stringify({ type: 'message', id: 'fixture-' + day + '-' + idx + '-' + role,
        timestamp: date.toISOString(), message: { role, content: 'private-' + role, ...extra } }));
    };
    point(0, 'user');
    for (const [i, [provider, model]] of models.entries()) {
      if (day > 6 && i && day % (i + 4) === 3) continue;
      const volume = day < 7 ? recent[i]?.[6 - day] : (day * day * (8 - i) + 299 * (6 - i) + 47 * day) % (2100 - i * 250) + 4;
      if (!volume) continue;
      const usage = { input: volume * 139, output: volume * 52, cacheRead: volume * 287, cacheWrite: volume * 12,
        ...(i === 4 ? {} : { cost: { total: volume * (i + 1) / 3300 } }) };
      if (day < 30) monthly += volume * 490;
      if (!day) today += volume * 490;
      point(i, 'assistant', { provider, model, usage });
    }
  }
  return { lines: rows.join('\n') + '\n', monthly, today };
}

export async function checkUsage(browser, host, width, until) {
  const capture = process.env.PI_GO_SCREENSHOTS;
  const height = capture ? (width < 700 ? 1750 : 1550) : 850;
  const context = await browser.newContext({ viewport: { width, height }, locale: 'zh-CN', reducedMotion: 'reduce' });
  const { pairLink } = host.startPairWindow(90);
  const page = await context.newPage();
  page.setDefaultTimeout(8500);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const button = name => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
  const summary = page.getByRole('region', { name: '用量汇总' });
  const report = page.locator('.usage-view');
  const ready = () => page.locator('.usage-view[aria-busy="false"]').waitFor();
  const snap = async tag => {
    if (!capture) return;
    mkdirSync(capture, { recursive: true });
    if (tag === 'overview') await page.locator('.dsh-toast[data-open=true]').waitFor({ state: 'hidden' });
    await page.screenshot({ path: join(capture, 'usage-' + width + '-' + tag + '.png') });
    if (tag === 'overview' || tag === 'dark') {
      const first = await report.locator('.usage-activity').boundingBox();
      const last = await report.locator('.usage-trend').boundingBox();
      const clip = { ...first, height: last.y + last.height - first.y };
      await page.screenshot({ clip, path: join(capture, 'usage-' + width + '-' + tag + '-charts.png') });
    }
  };
  let reject = false;
  let rollover = false;
  let held;
  let release;
  const original = host.runRpc;
  host.runRpc = async function(req, device) {
    if (req.method !== 'host.usage') return original.call(this, req, device);
    if (reject) {
      reject = false;
      throw new Error('模拟统计读取失败');
    }
    const result = await original.call(this, req, device);
    if (rollover) {
      rollover = false;
      return { ...result, nextBoundaryAt: new Date(Date.parse(result.generatedAt) + 900).toISOString() };
    }
    if (req.params.range === 1) {
      // Simulate a Host at 16:15 in China, independently of the test machine.
      return { ...result, timeZone: 'Asia/Shanghai', generatedAt: result.endDate + 'T08:15:00Z' };
    }
    if (held && req.params.range === 7) {
      held.started = true;
      await held.wait;
    }
    return result;
  };
  try {
    await context.route('**/*', route => new URL(route.request().url()).origin === new URL(pairLink).origin ? route.continue() : route.abort());
    await page.goto(pairLink);
    await button('连接并绑定宿主机').click();
    await page.getByText(/已连接宿主机|已连接，部分 Pi 配置读取失败/).first().waitFor();
    if (!await button('设置').isVisible()) await page.getByTitle('展开侧边栏').first().click();
    await button('设置').click();
    const open = () => page.getByText('使用统计', { exact: true }).first().click();
    await page.getByPlaceholder('搜索设置…').fill('Token');
    await open();
    await page.getByText('所选时段暂无模型用量').waitFor();
    const file = host.indexer.createSessionFile('stats-' + width, host.store.listWorkspaces()[0].path);
    const { lines, monthly, today } = sampleHistory();
    appendFileSync(file, lines);
    await button('刷新使用统计').click();
    await page.getByText('用量明细', { exact: true }).waitFor();
    await ready();
    assert.equal(await report.locator('.usage-days button').count(), 365);
    assert.equal(await report.locator('.usage-days > *').count(), 53 * 7);
    assert.equal(await report.locator('.usage-row').count(), 3);
    assert(!await report.innerText().then(text => text.includes('private-')));
    assert(await report.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'usage page overflows');
    const curves = report.getByRole('slider').locator('svg path');
    assert.equal(await curves.count(), 3);
    assert.equal(await button('近 7 天').getAttribute('aria-pressed'), 'true');
    assert.equal(await report.locator('.usage-axis-x').count(), 7);
    await report.getByText('每日 Token 趋势图', { exact: true }).waitFor();
    assert(await curves.evaluateAll(paths => paths.every(p => p.getAttribute('d').includes('C') && p.getTotalLength() > 0)));
    await snap('overview');
    const legend = report.locator('.usage-legend button');
    const modelColors = () => legend.evaluateAll(items => Object.fromEntries(items.map(el =>
      [el.title, getComputedStyle(el.querySelector('i')).backgroundColor])));
    const tokenColors = await modelColors();
    const single = legend.filter({ hasText: 'GPT-5.4' });
    await single.click();
    assert.equal(await curves.count(), 1);
    await button('费用').click();
    assert.deepEqual(await modelColors(), tokenColors, 'changing metric recolored a model');
    assert.equal(await single.getAttribute('aria-pressed'), 'true');
    await single.click();
    await button('Token').click();
    assert.equal(await curves.count(), 3);
    const activity = report.locator('.usage-days button');
    await activity.last().focus();
    await report.locator('.usage-activity-popover').waitFor();
    await page.keyboard.press('ArrowLeft');
    assert(await activity.nth(357).evaluate(el => el === document.activeElement));
    await button('近 30 天').click();
    await ready();
    assert.equal(await curves.count(), 5);
    assert.equal(await report.locator('.usage-row').count(), 5);
    await button('精确数值').click();
    await summary.getByText(monthly.toLocaleString('zh-CN'), { exact: true }).waitFor();
    await button('每周').click();
    assert.equal(await report.locator('.usage-weeks button').count(), 53);
    await button('累计').click();
    await report.locator('.usage-weeks button').last().focus();
    await page.keyboard.press('ArrowLeft');
    assert(await report.locator('.usage-weeks button').nth(51).evaluate(el => el === document.activeElement));
    await button('每日').click();
    await button('费用').click();
    const unpriced = legend.filter({ hasText: 'local-model' });
    await unpriced.click();
    await report.getByText('所选模型没有记录费用', { exact: true }).waitFor();
    assert.equal(await curves.count(), 0);
    await unpriced.click();
    const slider = report.getByRole('slider');
    await slider.focus();
    await page.keyboard.press('Home');
    assert.equal(await slider.getAttribute('aria-valuenow'), '0');
    await report.locator('.usage-popover').waitFor();
    await button('供应商').click();
    assert.equal(await report.locator('.usage-row').count(), 4);
    await button('按费用排序').click();
    await report.locator('.usage-row summary').first().click();
    await report.getByText('调用次数', { exact: true }).first().waitFor();
    await snap('detail');
    held = { wait: new Promise(resolve => { release = resolve; }) };
    await button('近 7 天').click();
    await until(() => held.started, 'delayed usage report');
    await report.getByLabel('更多时间范围', { exact: true }).selectOption('1');
    await summary.waitFor();
    await button('简化数值').waitFor();
    await summary.getByText(today.toLocaleString('zh-CN'), { exact: true }).waitFor();
    release();
    reject = true;
    await button('刷新使用统计').click();
    await page.getByText(/模拟统计读取失败/).first().waitFor();
    await summary.getByText(today.toLocaleString('zh-CN'), { exact: true }).waitFor();
    await button('重试').click();
    await ready();
    assert.equal(await slider.getAttribute('aria-valuemax'), '16');
    await slider.focus();
    await page.keyboard.press('End');
    await report.locator('.usage-popover').getByText('16:00', { exact: true }).waitFor();
    for (const option of ['90', '365', 'all']) {
      await report.getByLabel('更多时间范围', { exact: true }).selectOption(option);
      await ready();
      assert(await report.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      assert(Number(await slider.getAttribute('aria-valuemax')) > 25);
    }
    await page.keyboard.press('Escape');
    await page.getByPlaceholder('搜索设置…').fill('');
    await page.getByText('主题', { exact: true }).first().click();
    await button('深色').click();
    await page.keyboard.press('Escape');
    await open();
    await page.getByText('用量明细', { exact: true }).waitFor();
    await ready();
    await snap('dark');
    // Another device finishes a turn and removes it while Settings stays open.
    const activeId = 'fresh-' + width;
    const dir = host.store.listWorkspaces()[0].path;
    const active = host.indexer.createSessionFile(activeId, dir);
    appendFileSync(active, JSON.stringify({ type: 'message', id: 'fresh-reply', timestamp: new Date().toISOString(),
      message: { role: 'assistant', provider: 'fixture', model: 'live-usage-update', usage: { input: 22, output: 15 } }
    }) + '\n');
    await host.pool.sendRpc(activeId, dir, { type: 'prompt', message: 'new request' });
    const live = report.getByText('live-usage-update', { exact: true }).first();
    await live.waitFor();
    await host.runRpc({ method: 'sessions.delete', params: { sessionId: activeId } }, 'other-device');
    await live.waitFor({ state: 'hidden' });
    await ready();
    // A quiet Host should roll over without a session event or a manual reload.
    // Also check a selected model below the top four in a different metric.
    const extra = host.indexer.createSessionFile('prices-' + width, dir);
    for (let i = 0; i < 5; i++) {
      appendFileSync(extra, JSON.stringify({ type: 'message', id: 'priced-' + i, timestamp: new Date().toISOString(),
        message: { role: 'assistant', provider: 'fixture', model: 'extra-' + i, usage: { input: 40, cost: 10 + i } }
      }) + '\n');
    }
    await button('刷新使用统计').click();
    await ready();
    assert.equal(await legend.count(), 5);
    const pinned = legend.filter({ hasText: 'GLM-5.1' });
    await pinned.click();
    await button('费用').click();
    assert.equal(await curves.count(), 1, 'cost ranking dropped the selected model');
    assert.equal(await pinned.getAttribute('aria-pressed'), 'true');
    await pinned.click();
    assert.equal(await legend.filter({ hasText: 'extra-' }).count(), 4);
    rollover = true;
    await button('刷新使用统计').click();
    await ready();
    unlinkSync(extra);
    await report.getByText('extra-4', { exact: true }).first().waitFor({ state: 'hidden' });
    await ready();
    assert.equal(await legend.count(), 3);
    unlinkSync(file);
    await button('刷新使用统计').click();
    await page.getByText('所选时段暂无模型用量').waitFor();
    assert.deepEqual(errors, []);
    console.log('PASS', width + 'px Host usage: totals, search, heatmap, trend, filters, missing prices, stale ranges, rollover, updates and deletion');
  } catch (error) {
    await snap('error');
    throw error;
  } finally {
    release?.();
    host.runRpc = original;
    await context.close();
  }
}
