import { runChild } from './child-command.js';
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

function append(log: string, chunk: string) {
  const text = log + chunk;
  // Retain initial diagnostics and final npm errors without an unbounded
  // buffer or making verbose output fail a successful installation.
  return text.length <= 64 * 1024 ? text : text.slice(0, 8192) + '\n…\n' + text.slice(-48 * 1024);
}

export const runRuntimeCommand: ExecRunner = async (cmd, args, opts) => {
  const timeout = opts?.timeoutMs ?? 15_000;
  const command = cliCommand(cmd, args);
  let stdout = '';
  let stderr = '';
  const { code, signal } = await runChild(command.file, command.args, {
    cwd: opts?.cwd, signal: opts?.signal, timeoutMs: timeout,
    timeoutMessage: `Pi 操作超时（${timeout / 1000} 秒）`,
    cancelMessage: 'Host 正在关闭，已取消 Pi 操作',
    stdout(chunk) { stdout = append(stdout, chunk); },
    stderr(chunk) { stderr = append(stderr, chunk); }
  });
  if (code !== 0) {
    const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n');
    throw new Error(detail || `Pi 工具命令执行失败 (${code ?? signal})`);
  }
  return { stdout, stderr };
};
