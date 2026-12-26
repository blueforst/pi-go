import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export async function selectExistingWorkspace(page, workspace) {
  await page.getByRole('button', { name: '选择工作区目录', exact: true }).filter({ visible: true }).first().click();
  const picker = page.getByRole('dialog', { name: '浏览宿主机目录' });
  // The path input also has this title when the workspace is already selected.
  await picker.getByRole('button').and(picker.getByTitle(workspace.path, { exact: true })).click();
  await picker.waitFor({ state: 'hidden' });
}

export async function checkDirectoryPicker(page, root, { calls, button, hold, flush, legacy, waitForReply }) {
  const target = join(root, '中文目录 & 100%');
  mkdirSync(target);
  mkdirSync(join(target, '.hidden'));
  writeFileSync(join(target, 'not-a-folder'), '');
  for (let i = 0; i < 187; i++) mkdirSync(join(target, '项目-' + String(i).padStart(3, '0')));

  const picker = page.getByRole('dialog', { name: '浏览宿主机目录' });
  const path = picker.getByPlaceholder('/path/to/project');
  const nav = picker.getByRole('navigation', { name: '子文件夹' });
  const search = picker.getByRole('searchbox', { name: '筛选当前目录的文件夹' });
  const item = name => picker.getByText(name, { exact: true });
  const requests = () => calls.filter(r => r.method === 'directoryPicker.list' && r.params.path === target);
  const last = () => requests().at(-1).params;
  const next = nav.getByRole('button', { name: '下一页' });
  await button('选择工作区目录').click();
  await path.fill(target);
  await item('项目-000').waitFor();
  await item('1–60 / 187').waitFor();
  assert.equal(await picker.getByText(/^项目-\d+$/).count(), 60);
  assert(!last().snapshotId && last().limit === 60);
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 730 });
  const sheet = picker.locator('fieldset');
  await nav.waitFor();
  assert(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'picker overflow on a small screen');
  if (process.env.PI_GO_SCREENSHOTS) {
    mkdirSync(process.env.PI_GO_SCREENSHOTS, { recursive: true });
    await sheet.screenshot({ path: join(process.env.PI_GO_SCREENSHOTS, 'directory-picker.png') });
  }
  await page.setViewportSize(desktop);
  await next.click();
  await item('项目-060').waitFor();
  const { snapshotId } = last();
  assert(snapshotId && last().offset === 60);
  hold('directoryPicker.list', target);
  await next.click();
  await waitForReply();
  await search.fill('186');
  await item('项目-186').waitFor();
  await flush();
  assert.equal(last().snapshotId, snapshotId);
  assert.equal(last().offset, 0);
  assert(!await item('项目-120').isVisible());
  await search.fill('未创建');
  await item('没有匹配的文件夹').waitFor();
  mkdirSync(join(target, '未创建'));
  await picker.getByRole('button', { name: '刷新文件夹' }).click();
  await item('未创建').waitFor();
  assert(!last().snapshotId, 'a picker refresh reused an old index');
  await item('未创建').click();
  await item('该目录下没有子文件夹').waitFor();
  assert.equal(await path.inputValue(), join(target, '未创建'));
  legacy(true);
  await picker.getByRole('button', { name: '返回上级目录' }).click();
  await item('1–60 / 188').waitFor();
  const count = requests().length;
  await next.click();
  await item('61–120 / 188').waitFor();
  await search.fill('项目-186');
  await item('项目-186').waitFor();
  assert.equal(requests().length, count, 'a legacy picker should page and filter the full listing locally');
  legacy(false);
  await picker.getByRole('button', { name: '取消' }).click();
  await picker.waitFor({ state: 'hidden' });
  console.log('PASS directory picker paging, delayed navigation, cross-page filters, refresh and legacy Hosts');
}
