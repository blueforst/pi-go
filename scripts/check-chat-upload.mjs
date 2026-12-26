import { checkClipboard } from './check-clipboard.mjs';
// Chromium to a real Host through its Relay. The receiver reads bytes from
// disk and checks Pi's stdin payload; no model or external API is called.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ATTACHMENT_CHUNK_BYTES, ATTACHMENT_FILE_BYTES, ATTACHMENT_IMAGE_BYTES, splitAttachmentPrompt } from '../packages/protocol/dist/index.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

export async function checkFirstAttachment(browser, host, project, width) {
  const context = await browser.newContext({ viewport: { width, height: 850 }, locale: 'zh-CN', reducedMotion: 'reduce' });
  const calls = [];
  const original = host.runRpc;
  host.runRpc = async function(req, device) {
    if (req.method.startsWith('attachments.') || req.method === 'sessions.create') calls.push(req.method);
    return original.call(this, req, device);
  };
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    const { pairLink } = host.startPairWindow(90);
    await context.route('**/*', route => new URL(route.request().url()).origin === new URL(pairLink).origin ? route.continue() : route.abort());
    const button = name => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
    await page.goto(pairLink);
    await button('连接并绑定宿主机').click();
    await page.getByText(/已连接宿主机|已连接，部分 Pi 配置读取失败/).first().waitFor();
    const editor = page.locator('textarea.dsh-composer-input');
    const tray = page.getByRole('region', { name: '待发送附件' });
    const picker = page.getByRole('dialog', { name: '浏览宿主机目录' });
    assert.equal(host.store.listWorkspaces().length, 0);
    await editor.evaluate((input, encoded) => {
      const data = new DataTransfer();
      data.items.add(new File([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], '首张截图.png', { type: 'image/png' }));
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, png);
    await tray.locator('img').waitFor();
    assert(!await picker.isVisible());
    await button('发送').click();
    await picker.waitFor();
    await picker.getByRole('button', { name: '取消', exact: true }).click();
    await picker.waitFor({ state: 'hidden' });
    await tray.getByText('首张截图.png').waitFor();
    const dialog = page.waitForEvent('filechooser');
    await button('添加附件').click();
    await (await dialog).setFiles({ name: '本机草稿', mimeType: 'application/octet-stream', buffer: randomBytes(19) });
    await editor.fill('还未选择工作区的草稿');
    await button('发送').click();
    await picker.getByPlaceholder('/path/to/project').fill(project);
    await button('添加工作区').click();
    await picker.waitFor({ state: 'hidden' });
    await tray.getByText('本机草稿').waitFor();
    assert.equal(await tray.getByRole('button').count(), 2);
    assert.equal(await editor.inputValue(), '还未选择工作区的草稿');
    assert.equal(await page.getByText(/选择工作区后即可/).count(), 0);
    assert.equal(host.store.listWorkspaces().length, 1);
    assert.deepEqual(calls, [], 'choosing a workspace must never submit the draft');
    console.log('PASS', width + 'px first workspace keeps pasted and picked attachments locally until explicit send');
  } finally {
    host.runRpc = original;
    await context.close();
  }
}

export async function checkChatUpload(browser, relay, host, root, width, until) {
  const context = await browser.newContext({ viewport: { width, height: 850 }, locale: 'zh-CN', reducedMotion: 'reduce' });
  const project = join(root, '上传目录-' + width);
  mkdirSync(project);
  const workspace = host.store.addWorkspace(project, '附件测试');
  const other = host.store.listWorkspaces().find(ws => ws.id !== workspace.id);
  const calls = [];
  const replies = [];
  const sent = [];
  const original = host.runRpc;
  const originalDispatch = host.dispatchRpc;
  const originalSend = host.pool.sendRpc;
  let gate;
  let rejectPrompt = false;
  let loseReply = false;
  const lookups = [];
  host.dispatchRpc = async function(req, device) {
    const res = await originalDispatch.call(this, req, device);
    if (req.method === 'sessions.operation') lookups.push(res.state);
    if (loseReply && req.method === 'sessions.prompt') {
      loseReply = false;
      [...relay.clients][0].ws.terminate();
    }
    return res;
  };
  host.runRpc = async function(req, device) {
    if (req.method.startsWith('attachments.')) calls.push(req.method);
    if (rejectPrompt && req.method === 'sessions.prompt') {
      rejectPrompt = false;
      throw new Error('模拟拒绝消息');
    }
    const result = await original.call(this, req, device);
    if (req.method === 'attachments.begin') replies.push(result);
    if (gate && req.method === gate.method) {
      if (gate.offset && req.params.offset < gate.offset) {
        // Simulate a slow link so the client can start pipelining chunks.
        await new Promise(resolve => setTimeout(resolve, 60));
      } else {
        gate.ready = true;
        gate.count++;
        await gate.wait;
      }
    }
    return result;
  };
  host.pool.sendRpc = async function(sid, cwd, payload, ...rest) {
    if (payload.type === 'prompt') sent.push({ sid, cwd, ...payload });
    return originalSend.call(this, sid, cwd, payload, ...rest);
  };
  const hold = (method = 'attachments.write', offset = 0) => {
    let release;
    const wait = new Promise(resolve => { release = resolve; });
    gate = { release, wait, ready: false, method, offset, count: 0 };
  };
  const free = () => { gate?.release(); gate = null; };
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    const { pairLink } = host.startPairWindow(90);
    await context.route('**/*', route => new URL(route.request().url()).origin === new URL(pairLink).origin ? route.continue() : route.abort());
    const button = name => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
    const selectWorkspace = async ws => {
      await button('选择工作区目录').click();
      const picker = page.getByRole('dialog');
      await picker.getByTitle(ws.path, { exact: true }).click();
      await picker.waitFor({ state: 'hidden' });
    };
    const choose = async files => {
      const chooser = page.waitForEvent('filechooser');
      await button('添加附件').click();
      await (await chooser).setFiles(files);
    };
    const editor = page.locator('textarea.dsh-composer-input');
    const paste = () => editor.evaluate((input, encoded) => {
      const data = new DataTransfer();
      data.items.add(new File([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], '粘贴图片.png', { type: 'image/png' }));
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, png);
    const tray = page.getByRole('region', { name: '待发送附件' });
    const drop = () => tray.evaluate(target => {
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array([0, 1, 3, 0, 255])], '无扩展名'));
      const dispatch = (element, type) =>
        element.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
      dispatch(target, 'dragover');
      // A native drag can enter a new child just before release. WebView2
      // won't send a drop if the last dragenter didn't accept the file.
      // A synthetic DataTransfer in Chromium otherwise ignores dropEffect writes.
      Object.defineProperty(data, 'dropEffect', { value: 'none', writable: true });
      const accepted = !dispatch(target.firstElementChild, 'dragenter') && data.dropEffect === 'copy';
      if (accepted) dispatch(target.firstElementChild, 'drop');
      return accepted;
    });
    await page.goto(pairLink);
    await button('连接并绑定宿主机').click();
    await page.getByText(/已连接宿主机|已连接，部分 Pi 配置读取失败/).first().waitFor();
    await selectWorkspace(workspace);
    await editor.fill('输入法确认');
    const ignored = await editor.evaluate(input => {
      const enter = props => input.dispatchEvent(new KeyboardEvent('keydown', {
        bubbles: true, cancelable: true, key: 'Enter', ...props
      }));
      return [enter({ isComposing: true }), enter({ keyCode: 229 })];
    });
    assert.deepEqual(ignored, [true, true], 'IME confirmation was intercepted');
    await editor.dispatchEvent('keydown', { key: 'Enter', repeat: true });
    assert.equal(await editor.inputValue(), '输入法确认', 'held Enter sent another message');
    await editor.press('End');
    await editor.press('Shift+Enter');
    assert.equal(await editor.inputValue(), '输入法确认\n');
    await editor.fill('');
    const offTargetDrop = await page.evaluate(() => {
      const files = new DataTransfer();
      files.items.add(new File(['local'], '不要打开.txt'));
      const text = new DataTransfer();
      text.setData('text/plain', 'normal text drag');
      return [files, text].flatMap(dataTransfer => ['dragover', 'drop'].map(type => {
        const event = new DragEvent(type, { dataTransfer, cancelable: true, bubbles: true });
        document.body.dispatchEvent(event);
        return event.defaultPrevented;
      }));
    });
    assert.deepEqual(offTargetDrop, [true, true, false, false], 'only file navigation should be blocked off target');
    const file = { name: '随机 & 100%.bin', mimeType: 'application/octet-stream', buffer: randomBytes(401_235) };
    await choose([file, { name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) }]);
    await button('移除附件 empty.txt').click();
    assert(await drop(), 'file rejected when released over a child of the attachment tray');
    await paste();
    await tray.locator('img').waitFor();
    assert.equal(await tray.getByRole('button').count(), 3);
    assert.equal(calls.length, 0, 'draft files were sent before the user submitted');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await editor.fill('/name /tmp/报告.txt');
    await button('发送').click();
    await page.getByText('请将斜杠指令和附件分开发送').first().waitFor();
    assert.equal(calls.length, 0, 'a slash command must not transfer any attachments');
    assert.equal(await tray.getByRole('button').count(), 3);
    await editor.fill('核对附件');
    await selectWorkspace(other);
    assert(!await tray.isVisible(), 'files followed a workspace switch');
    assert.equal(await editor.inputValue(), '', 'draft text followed attachments into another workspace');
    await editor.fill('另一工作区的未发送内容');
    await selectWorkspace(workspace);
    await tray.waitFor();
    assert.equal(await editor.inputValue(), '核对附件');
    if (process.env.PI_GO_SCREENSHOTS) {
      mkdirSync(process.env.PI_GO_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.PI_GO_SCREENSHOTS, 'draft-' + width + '.png') });
    }
    if (width > 800) {
      hold();
      await button('发送').click();
      await until(() => gate.ready, 'hold chunk for cancellation');
      assert(!await drop(), 'a second file was accepted while uploading');
      await button('取消上传').click();
      await until(() => calls.includes('attachments.cancel'), 'cancel propagation');
      free();
      assert.equal(sent.length, 0);
      assert.equal(await editor.inputValue(), '核对附件');
      const directory = join(host.store.configDir, 'attachments');
      await until(() => !existsSync(directory) || readdirSync(directory).length === 0, 'temporary file cleanup');

      hold();
      await button('发送').click();
      await until(() => gate.ready, 'hold chunk during workspace switch');
      await selectWorkspace(other);
      assert(!await tray.isVisible());
      assert.equal(await editor.inputValue(), '另一工作区的未发送内容');
      const switchedAt = calls.length;
      free();
      await selectWorkspace(workspace);
      await tray.waitFor();
      assert.equal(await editor.inputValue(), '核对附件');
      assert.equal(sent.length, 0, 'old draft submitted after navigation');
      assert.equal(calls.length, switchedAt, 'previous upload continued after navigation');

      hold('attachments.begin');
      await button('发送').click();
      await until(() => gate.ready, 'hold resume during workspace switch');
      await selectWorkspace(other);
      free();
      await selectWorkspace(workspace);
      await tray.waitFor();

      hold();
      await button('发送').click();
      await until(() => gate.ready, 'hold receipt during reconnect');
      const previous = [...relay.clients][0].ws;
      previous.terminate();
      await until(() => relay.clients.size === 1 && [...relay.clients][0].ws !== previous && host.peers.size === 1, 'file reconnect');
      free();
      await page.getByText(/已连接宿主机|已连接，部分 Pi 配置读取失败/).first().waitFor();
      assert.equal(sent.length, 0);
      assert.equal(await editor.inputValue(), '核对附件');
    }
    hold('sessions.create');
    await button('发送').click();
    await until(() => gate.ready, 'new chat receipt blocked');
    await button('停止生成').waitFor();
    await editor.press('Enter');
    assert.equal(await page.getByText('新对话创建完成后将请求中止').count(), 0,
      'an empty Enter must not cancel a pending reply');
    await editor.fill('/compact');
    await editor.press('Enter');
    await page.getByText(/请稍候再执行压缩/).first().waitFor();
    assert.equal(await editor.inputValue(), '/compact', 'a rejected slash command discarded the draft');
    await editor.fill('');
    free();
    await until(() => sent.length === 1, 'new chat with attachments');
    await button('复制附件路径 粘贴图片.png').waitFor();
    await tray.waitFor({ state: 'hidden' });
    if (width > 800) {
      assert.deepEqual(replies.slice(0, 5).map(r => r.offset), [
        0, 0, ATTACHMENT_CHUNK_BYTES, ATTACHMENT_CHUNK_BYTES, 2 * ATTACHMENT_CHUNK_BYTES
      ], 'retry did not resume after navigation and reconnect');
    }
    const first = sent[0];
    assert.equal(first.cwd, workspace.path);
    const parsed = splitAttachmentPrompt(first.message);
    assert.equal(parsed.text, '核对附件');
    assert.deepEqual(parsed.files.map(f => f.name), [file.name, '无扩展名', '粘贴图片.png']);
    assert(readFileSync(parsed.files[0].path).equals(file.buffer));
    assert.deepEqual([...readFileSync(parsed.files[1].path)], [0, 1, 3, 0, 255]);
    assert.equal(first.images[0].data, png);
    assert.deepEqual(readdirSync(project), []);
    await button('浏览会话工作区文件').waitFor();
    await checkClipboard(page, parsed.text);
    await paste();
    await tray.waitFor();
    rejectPrompt = true;
    await button('发送').click();
    await page.getByText(/发送失败.*模拟拒绝消息/).first().waitFor();
    await tray.waitFor();
    assert.equal(sent.length, 1);
    await button('发送').click();
    await until(() => sent.length === 2, 'retry image-only follow-up');
    await tray.waitFor({ state: 'hidden' });
    assert.equal(sent[1].sid, first.sid);
    assert.equal(sent[1].images[0].data, png);
    assert.equal(splitAttachmentPrompt(sent[1].message).text, '');
    assert(!await page.evaluate(secret => JSON.stringify(localStorage).includes(secret), png));
    assert.equal(await page.getByRole('button', { name: '撤回并编辑', exact: true }).count(), 2,
      'host rejection left a phantom turn in the chat');
    const retainedPath = splitAttachmentPrompt(sent[1].message).files[0].path;
    const latest = name => page.getByRole('button', { name, exact: true }).last();
    const saved = calls.length;
    await latest('重新回答').click();
    await until(() => sent.length === 3, 'regenerate after retry');
    assert.equal(sent[2].images[0].data, png);
    assert.equal(splitAttachmentPrompt(sent[2].message).files[0].path, retainedPath);
    await latest('重新回答').waitFor();
    await latest('撤回并编辑').click();
    await tray.getByText(/已上传/).waitFor();
    assert.equal(await editor.inputValue(), '');
    const edited = width > 800 ? '/tmp/文件夹/报告.txt 再看一下' : '/ctx-data/图片.png 再看一下';
    await editor.fill(edited);
    if (width > 800) {
      await choose({ name: '补充.txt', mimeType: 'text/plain', buffer: Buffer.from('additional') });
      await tray.getByText('补充.txt', { exact: true }).waitFor();
      hold();
      await button('发送').click();
      await until(() => gate.ready, 'pause an added file alongside a recalled image');
      await button('取消上传').click();
      await until(() => calls.slice(saved).includes('attachments.cancel'), 'cancel the new upload');
      free();
      await tray.getByText(/已上传/).waitFor();
      assert.equal(await editor.inputValue(), edited);
    }
    await button('发送').click();
    await until(() => sent.length === 4, 'edit a recalled message after cancellation');
    assert.deepEqual(calls.slice(saved), width > 800 ? [
      'attachments.begin', 'attachments.write', 'attachments.cancel',
      'attachments.begin', 'attachments.write', 'attachments.finish'
    ] : [], 'only the added file should be transferred and cancelled');
    assert.equal(sent[3].images[0].data, png);
    assert.equal(splitAttachmentPrompt(sent[3].message).text, edited);
    assert.equal(splitAttachmentPrompt(sent[3].message).files[0].path, retainedPath);
    if (width > 800) {
      const added = splitAttachmentPrompt(sent[3].message).files[1];
      assert.equal(readFileSync(added.path, 'utf8'), 'additional');
      console.log('PASS cancelling an added file preserves the recalled image for retry');
    }
    if (width > 800 && process.argv.includes('--large')) {
      const path = join(root, '上限测试.iso');
      const content = randomBytes(ATTACHMENT_FILE_BYTES);
      writeFileSync(path, content);
      truncateSync(path, content.length + 1);
      const previous = calls.length;
      await choose(path);
      await page.getByText(/单个附件不能超过/).first().waitFor();
      assert(!await tray.isVisible());
      assert.equal(calls.length, previous);
      truncateSync(path, content.length);
      const oversized = [join(root, '首张.bin'), join(root, '第二张')];
      for (const name of oversized) writeFileSync(name, Buffer.from(png, 'base64'));
      truncateSync(oversized[0], ATTACHMENT_IMAGE_BYTES);
      await choose(oversized);
      await editor.fill('请核对图片');
      await button('发送').click();
      await tray.getByText(/图片合计最多/).waitFor();
      assert.equal(calls.length, previous, 'over-limit images reached the Host');
      assert.equal(await editor.inputValue(), '请核对图片');
      await button('移除附件 首张.bin').click();
      await button('移除附件 第二张').click();
      await editor.fill('');
      console.log('PASS rejected oversized images by content before uploading any bytes');
      const zip = join(root, '压缩包.zip');
      const archive = Buffer.concat([Buffer.from('504b0506', 'hex'), Buffer.alloc(18)]);
      writeFileSync(zip, archive);
      await choose([path, zip]);
      await tray.waitFor();
      hold('attachments.write', 3 * ATTACHMENT_CHUNK_BYTES);
      const start = Date.now();
      await button('发送').click();
      await until(() => gate.count >= 4, 'concurrent chunk acknowledgments');
      assert.equal(gate.count, 4);
      assert.equal(sent.length, 4, 'prompt submitted with outstanding writes');
      free();
      await until(() => sent.length === 5, '20 MiB file');
      const batch = splitAttachmentPrompt(sent[4].message);
      assert.equal(batch.files.length, 2);
      assert(readFileSync(batch.files[0].path).equals(content));
      assert(readFileSync(batch.files[1].path).equals(archive));
      console.log('PASS 20 MiB and ZIP bytes, larger file rejected in browser.', Date.now() - start, 'ms');
    }
    if (width > 800) {
      for (const reselect of [false, true]) {
        const text = reselect ? '重选同一张图片' : '丢失消息回执';
        await editor.fill(text);
        await paste();
        await tray.waitFor();
        const count = sent.length;
        const previous = [...relay.clients][0].ws;
        const before = lookups.length;
        loseReply = true;
        await button('发送').click();
        await until(() => sent.length === count + 1 && !loseReply, 'accepted prompt before disconnect');
        await until(() => relay.clients.size === 1 && [...relay.clients][0].ws !== previous && host.peers.size === 1, 'prompt reconnect');
        await page.getByText(/已连接宿主机|已连接，部分 Pi 配置读取失败/).first().waitFor();
        await tray.waitFor();
        assert.equal(await editor.inputValue(), text);
        const start = calls.length;
        if (reselect) {
          await button('移除附件 粘贴图片.png').click();
          await tray.waitFor({ state: 'hidden' });
          await paste();
          await tray.waitFor();
        }
        await button('发送').click();
        await until(() => lookups.length > before || sent.length > count + 1, 'lookup after lost prompt receipt');
        assert.equal(lookups.at(-1), 'accepted');
        assert.equal(sent.length, count + 1, 'Pi was asked to execute the same task twice');
        if (!reselect) assert(!calls.slice(start).includes('attachments.begin'), 'the same draft uploaded twice');
        await tray.waitFor({ state: 'hidden' });
        await page.getByText(text, { exact: true }).first().waitFor();
      }
      console.log('PASS lost prompt receipt: same draft and reselected image recover once');
    }
    assert.deepEqual(errors, []);
    console.log('PASS', width + 'px', 'picker, paste, drop, private drafts, upload, byte equality, retry, regenerate and edit');
  } finally {
    free();
    await context.close();
    host.runRpc = original;
    host.dispatchRpc = originalDispatch;
    host.pool.sendRpc = originalSend;
  }
}
