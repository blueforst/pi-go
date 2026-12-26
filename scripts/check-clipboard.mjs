import assert from 'node:assert/strict';

// Stub all writes so the test never touches the user's system clipboard.
export async function checkClipboard(page, expectedText) {
  const row = page.locator('[data-turn-id]').first();
  const button = name => row.getByRole('button', { name, exact: true });
  const copyTurn = async () => {
    await button('更多操作').click();
    await page.getByRole('menuitem', { name: '复制问答全文' }).click();
  };
  const toast = page.locator('.dsh-toast[data-open="true"]');
  await page.evaluate(() => {
    window.clipboardTest = { writes: [], denied: true };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async text => {
        if (window.clipboardTest.denied) throw new DOMException('Denied', 'NotAllowedError');
        window.clipboardTest.writes.push(text);
      }
    } });
    Object.defineProperty(document, 'execCommand', { configurable: true, value: cmd => {
      if (cmd !== 'copy' || !(document.activeElement instanceof HTMLTextAreaElement)) return false;
      window.clipboardTest.writes.push(document.activeElement.value);
      return true;
    } });
  });
  const menu = page.getByRole('menu');
  const trigger = button('更多操作');
  await trigger.click();
  await menu.waitFor();
  const visible = await menu.evaluate(panel => [...panel.querySelectorAll('button')].every(btn => {
    const r = btn.getBoundingClientRect();
    return btn.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  }));
  assert(visible, 'a reply menu command was clipped');
  await page.keyboard.press('End');
  assert(await menu.getByRole('menuitem').last().evaluate(el => el === document.activeElement));
  await page.keyboard.press('ArrowDown');
  assert(await menu.getByRole('menuitem').first().evaluate(el => el === document.activeElement));
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  assert(await trigger.evaluate(el => el === document.activeElement));
  await button('复制回答').click();
  await toast.filter({ hasText: '无法访问剪贴板' }).waitFor();
  assert(!await button('复制回答').evaluate(el => el.style.color.includes('dsh-ok')));
  await copyTurn();
  assert((await toast.innerText()).includes('无法访问剪贴板'));
  assert.equal(await page.evaluate(() => window.clipboardTest.writes.length), 0);
  assert(await toast.evaluate(el => el.getBoundingClientRect().width <= window.innerWidth - 20));
  await page.evaluate(() => { window.clipboardTest.denied = false; });
  await button('复制消息').click();
  await copyTurn();
  await toast.filter({ hasText: '已复制本轮问答' }).waitFor();
  const [message, transcript] = await page.evaluate(() => window.clipboardTest.writes);
  assert.equal(message, expectedText);
  assert(transcript.startsWith('User:\n' + expectedText + '\n\nAssistant:\n'));
  assert(!transcript.includes('宿主机路径'));
  const count = await page.locator('textarea').count();
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }));
  await button('复制回答').click();
  const fallback = await page.evaluate(() => window.clipboardTest.writes.at(-1));
  assert(transcript.endsWith(fallback));
  assert.equal(await page.locator('textarea').count(), count);
  await page.evaluate(() => {
    delete navigator.clipboard;
    delete document.execCommand;
    delete window.clipboardTest;
  });
}
