import { execFile, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cliCommand } from './cli-command.js';

export interface ExecRunnerResult {
  stdout: string;
  stderr: string;
}

export type ExecRunner = (
  cmd: string,
  args: string[],
  opts?: { timeoutMs?: number; cwd?: string; signal?: AbortSignal }
) => Promise<ExecRunnerResult>;

const windows = process.platform === 'win32';

// npm can run lifecycle helpers that inherit both pipes. Terminating just
// the parent can leave those helpers writing to a discarded staging area.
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

function append(log: string, chunk: string) {
  const text = log + chunk;
  // Retain initial diagnostics and final npm errors without an unbounded
  // buffer or making verbose output fail a successful installation.
  return text.length <= 64 * 1024 ? text : text.slice(0, 8192) + '\n…\n' + text.slice(-48 * 1024);
}

export const runRuntimeCommand: ExecRunner = async (cmd, args, opts) => {
  const signal = opts?.signal;
  const timeout = opts?.timeoutMs ?? 15_000;
  const cancelled = 'Host 正在关闭，已取消 Pi 操作';
  if (signal?.aborted) throw new Error(cancelled);
  const command = cliCommand(cmd, args);
  const child = spawn(command.file, command.args, {
    cwd: opts?.cwd, stdio: ['ignore', 'pipe', 'pipe'],
    detached: !windows, windowsHide: true
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout = append(stdout, chunk); });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = append(stderr, chunk); });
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
  const timer = setTimeout(() => interrupt(new Error(`Pi 操作超时（${timeout / 1000} 秒）`)), timeout);
  let code: number | null;
  try {
    code = await Promise.race([closed, interrupted]);
  } catch (error) {
    await terminate(child);
    child.stdout.destroy();
    child.stderr.destroy();
    await Promise.race([closed.catch(() => undefined), delay(1000, undefined, { ref: false })]);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  if (code !== 0) {
    const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n');
    throw new Error(detail || `Pi 工具命令执行失败 (${code ?? child.signalCode})`);
  }
  return { stdout, stderr };
};
