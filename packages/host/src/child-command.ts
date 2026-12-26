import { execFile, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Readable } from 'node:stream';

interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  timeoutMessage: string;
  signal?: AbortSignal;
  cancelMessage?: string;
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
}

const windows = process.platform === 'win32';

// Git and npm can start helpers which keep the output pipes open. On Unix
// each command gets its own process group. Windows can stop a live tree.
async function terminate(child: ChildProcess) {
  if (!child.pid) return;
  if (!windows) {
    try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* Fallback below. */ }
  } else if (child.exitCode === null && child.signalCode === null) {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    await new Promise<void>(resolve => {
      execFile(taskkill, ['/pid', String(child.pid), '/t', '/f'],
        { timeout: 1500, windowsHide: true }, () => resolve());
    });
  }
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

export async function runChild(file: string, args: string[], options: CommandOptions) {
  const { signal } = options;
  const cancelled = options.cancelMessage ?? '命令已取消';
  if (signal?.aborted) throw new Error(cancelled);
  const child = spawn(file, args, {
    cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'],
    detached: !windows, windowsHide: true
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('close', resolve);
    child.once('error', reject);
    child.stdout.once('error', reject);
    child.stderr.once('error', reject);
  });
  let interrupt!: (err: Error) => void;
  const interrupted = new Promise<never>((_, reject) => { interrupt = reject; });
  const onAbort = () => interrupt(new Error(cancelled));
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => interrupt(new Error(options.timeoutMessage)), options.timeoutMs);
  let reading = true;
  async function read(stream: Readable, consume: (chunk: string) => void) {
    for await (const chunk of stream.setEncoding('utf8')) {
      if (reading) consume(chunk);
    }
  }
  try {
    const complete = Promise.all([closed, read(child.stdout, options.stdout), read(child.stderr, options.stderr)]);
    const [code] = await Promise.race([complete, interrupted]);
    return { code, signal: child.signalCode };
  } catch (error) {
    reading = false;
    await terminate(child);
    child.stdout.destroy();
    child.stderr.destroy();
    await Promise.race([closed.catch(() => undefined), delay(1000, undefined, { ref: false })]);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
