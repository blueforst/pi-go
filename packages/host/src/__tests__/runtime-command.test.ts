import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runRuntimeCommand } from '../runtime-command.js';

describe('Pi probe and installer processes', () => {
  it('keeps both ends of large output and closes stdin', async () => {
    const script = `
      process.stdin.on('end', () => {
        console.log('start', 'x'.repeat(5 * 1024 * 1024), 'end');
        console.error('warning', 'z'.repeat(300000), 'done');
      });
      process.stdin.resume();
    `;
    const result = await runRuntimeCommand(process.execPath, ['-e', script]);
    expect(result.stdout).toMatch(/^start.*\n…\n.*end\s*$/);
    expect(result.stderr).toMatch(/^warning.*\n…\n.*done\s*$/);
    expect(result.stdout.length).toBeLessThanOrEqual(64 * 1024);
    expect(result.stderr.length).toBeLessThanOrEqual(64 * 1024);
  }, 15_000);

  it('does not start a command after shutdown or wait for its full timeout', async () => {
    await expect(runRuntimeCommand('missing-pi', [], { signal: AbortSignal.abort() })).rejects.toThrow('取消');
    await expect(runRuntimeCommand(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'],
      { timeoutMs: 300 })).rejects.toThrow('超时');
  }, 8000);

  it('also stops an installer helper holding the inherited pipes open', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-go-helper-'));
    const file = path.join(root, 'port');
    const script = path.join(root, 'installer.cjs');
    fs.writeFileSync(script, `
      if (process.argv[2] === 'helper') {
        const server = require('node:net').createServer(socket => socket.end());
        server.listen(0, '127.0.0.1', () => {
          require('node:fs').writeFileSync(process.argv[3], String(server.address().port));
        });
        setTimeout(() => server.close(), 12000);
      } else {
        require('node:child_process').spawn(process.execPath, [__filename, 'helper', process.argv[2]], { stdio: 'inherit' });
      }
    `);
    const cancel = new AbortController();
    const pending = runRuntimeCommand(process.execPath, [script, file], { signal: cancel.signal });
    const result = expect(pending).rejects.toThrow('取消');
    try {
      await vi.waitFor(() => expect(Number(fs.readFileSync(file, 'utf8'))).toBeGreaterThan(0), { timeout: 8000 });
      const port = Number(fs.readFileSync(file, 'utf8'));
      cancel.abort();
      await result;
      await vi.waitFor(async () => {
        const alive = await new Promise<boolean>(resolve => {
          const socket = net.connect(port, '127.0.0.1');
          socket.once('connect', () => { socket.destroy(); resolve(true); });
          socket.once('error', () => resolve(false));
        });
        expect(alive).toBe(false);
      }, { timeout: 1500 });
    } finally {
      cancel.abort();
      await result;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});
