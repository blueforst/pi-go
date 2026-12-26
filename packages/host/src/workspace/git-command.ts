import { execFile, spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { directoryKey } from '../host-paths.js';

const exec = promisify(execFile);
const gitArgs = ['--no-pager', '-c', 'color.ui=false', '-c', 'core.quotepath=false'];
const expired = 'Git 操作超时，请检查仓库状态后刷新';

// Git for Windows uses the spelling of cwd as a literal pathspec, even when
// core.ignorecase is enabled. A mismatched prefix hides tracked changes.
async function diskSpelling(cwd: string, prefix: string) {
  const parts = prefix.split('/').filter(Boolean);
  let dir = path.resolve(await fs.realpath(cwd), '../'.repeat(parts.length));
  let actual = '';
  for (const part of parts) {
    const names = await fs.readdir(dir);
    const folded = part.toLowerCase();
    const name = names.includes(part) ? part : names.find(n => n.toLowerCase() === folded);
    if (!name) return;
    dir = path.join(dir, name);
    actual += name + '/';
  }
  if (actual !== prefix && directoryKey(dir) === directoryKey(cwd)) return { dir, prefix: actual };
}

function environment() {
  const env = { ...process.env };
  // A Host started by a Git hook may have inherited another repository.
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|GLOB_PATHSPECS|NOGLOB_PATHSPECS|ICASE_PATHSPECS)$/i.test(key)) {
      delete env[key];
    }
  }
  return {
    ...env, GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1',
    GIT_OPTIONAL_LOCKS: '0', LANG: 'C', LC_ALL: 'C', LANGUAGE: 'C'
  };
}

interface Options {
  allowEmpty?: boolean;
  allowNonRepo?: boolean;
  preview?: boolean;
}

export class GitCommand {
  readonly cwd: string;
  private readonly deadline: number;

  constructor(cwd: string, budgetMs = 10_000) {
    this.cwd = path.resolve(cwd);
    this.deadline = Date.now() + budgetMs;
  }

  private timeout() {
    const timeout = this.deadline - Date.now();
    if (timeout <= 0) throw new Error(expired);
    return timeout;
  }

  status(paths: string[], onRecord: (row: string) => void): Promise<void> {
    // Git for Windows can stat missing files repeatedly during one status.
    // Cache directory entries for that process only. A targeted recheck should
    // not enumerate an entire directory just to inspect a single path.
    const cache = process.platform === 'win32' && !paths.length ? ['-c', 'core.fscache=true'] : [];
    return this.records([...cache, 'status', '--porcelain=v2', '-z', '--branch',
      '--no-ahead-behind', paths.length ? '--untracked-files=normal' : '--untracked-files=all',
      '--', ...(paths.length ? paths : ['.'])], '\0', onRecord);
  }

  // The output can exceed execFile's buffer even for a single small page.
  // Decode UTF-8 across chunks and keep only the unfinished record.
  async records(args: string[], separator: '\0' | '\n', onRecord: (row: string) => void): Promise<void> {
    const child = spawn('git', [...gitArgs, ...args], {
      cwd: this.cwd, env: environment(), timeout: this.timeout(), killSignal: 'SIGKILL',
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    let pending = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < 1500) stderr += chunk.slice(0, 1500 - stderr.length);
    });
    const exit = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.stderr.once('error', reject);
      child.once('close', resolve);
    });
    async function read() {
      for await (const chunk of child.stdout.setEncoding('utf8')) {
        const data = pending + chunk;
        let start = 0;
        let end: number;
        while ((end = data.indexOf(separator, start)) !== -1) {
          onRecord(data.slice(start, end));
          start = end + 1;
        }
        pending = data.slice(start);
        if (pending.length > 128 * 1024) throw new Error('Git 输出记录过长');
      }
    }
    try {
      const [code] = await Promise.all([exit, read()]);
      if (child.killed) throw new Error(expired);
      if (code !== 0) throw new Error(stderr.trim() || 'Git 操作失败');
      if (pending) throw new Error('Git 输出记录不完整');
    } catch (err) {
      if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('未找到 Git 命令或工作区目录');
      throw err;
    }
  }

  async run(args: string[], options: Options = {}): Promise<string> {
    const timeout = this.timeout();
    try {
      const command = exec('git', [...gitArgs, ...args], {
        cwd: this.cwd, env: environment(), timeout, killSignal: 'SIGKILL',
        windowsHide: true, encoding: 'utf8', maxBuffer: options.preview ? 160 * 1024 : 4 * 1024 * 1024
      });
      command.child.stdin?.end();
      return (await command).stdout;
    } catch (err) {
      const error = err as { code?: string | number; killed?: boolean; message?: string; stderr?: string; stdout?: string };
      const stderr = error.stderr?.trim();
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        if (options.preview && error.message?.startsWith('stdout') && error.stdout) return error.stdout;
        throw new Error('Git 输出过大，请缩小工作区范围');
      }
      if (error.killed) throw new Error(expired);
      if (error.code === 'ENOENT') throw new Error('未找到 Git 命令或工作区目录');
      if (options.allowEmpty && error.code === 1 && !stderr) return '';
      if (options.allowNonRepo && error.code === 128 &&
        (stderr?.startsWith('fatal: not a git repository (or any') ||
          stderr === 'fatal: this operation must be run in a work tree')) return '';
      throw new Error((stderr || error.message || 'Git 操作失败').slice(0, 1500));
    }
  }

  async root(): Promise<string | null> {
    const value = await this.run(['rev-parse', '--is-inside-work-tree', '--show-toplevel'], { allowNonRepo: true });
    if (!value.startsWith('true\n')) return null;
    return path.resolve(value.slice(5).replace(/\n$/, ''));
  }

  async statusLocation(): Promise<{ git: GitCommand; prefix: string } | null> {
    const raw = await this.run(['rev-parse', '--is-inside-work-tree', '--show-prefix'], { allowNonRepo: true });
    if (!raw.startsWith('true\n')) return null;
    const prefix = raw.slice(5).replace(/\n$/, '');
    if (prefix && (process.platform === 'win32' || process.platform === 'darwin')) {
      // Parent directories can be traversable but not listable. Git can
      // still operate in the original workspace in that case.
      const disk = await diskSpelling(this.cwd, prefix).catch(() => undefined);
      if (disk) return { git: new GitCommand(disk.dir, this.deadline - Date.now()), prefix: disk.prefix };
    }
    return { git: this, prefix };
  }
}
