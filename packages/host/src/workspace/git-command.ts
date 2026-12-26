import { promises as fs } from 'node:fs';
import path from 'node:path';
import { runChild } from '../child-command.js';
import { directoryKey } from '../host-paths.js';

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
  onPreviewLimit?: () => void;
}

// Read-only Git children belong to one Host lifetime. Track individual
// commands because a failed parallel lookup may leave its siblings running.
export class GitReads {
  private readonly pending = new Set<ReturnType<typeof runChild>>();

  constructor(readonly signal: AbortSignal) {}

  async track(task: ReturnType<typeof runChild>) {
    this.pending.add(task);
    try {
      return await task;
    } finally {
      this.pending.delete(task);
    }
  }

  drain() {
    return Promise.allSettled(this.pending);
  }
}

export class GitCommand {
  readonly cwd: string;
  private readonly deadline: number;

  constructor(cwd: string, budgetMs = 10_000, private readonly reads?: GitReads) {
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

  private async execute(args: string[], stdout: (chunk: string) => void, options: Options = {}) {
    let error = '';
    try {
      const task = runChild('git', [...gitArgs, ...args], {
        cwd: this.cwd, env: environment(), timeoutMs: this.timeout(), timeoutMessage: expired, stdout,
        signal: this.reads?.signal, cancelMessage: 'Host 正在关闭，已取消 Git 查询',
        stderr(chunk) {
          if (error.length < 1500) error += chunk.slice(0, 1500 - error.length);
        }
      });
      const { code } = await (this.reads ? this.reads.track(task) : task);
      if (code === 0) return true;
      const detail = error.trim();
      if (options.allowEmpty && code === 1 && !detail) return false;
      if (options.allowNonRepo && code === 128 &&
        (detail.startsWith('fatal: not a git repository (or any') ||
          detail === 'fatal: this operation must be run in a work tree')) return false;
      throw new Error(detail || 'Git 操作失败');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('未找到 Git 命令或工作区目录');
      throw err;
    }
  }

  // Decode UTF-8 across chunks and keep only the unfinished record.
  async records(args: string[], separator: '\0' | '\n', onRecord: (row: string) => void): Promise<void> {
    let pending = '';
    await this.execute(args, chunk => {
      const data = pending + chunk;
      let start = 0;
      let end: number;
      while ((end = data.indexOf(separator, start)) !== -1) {
        onRecord(data.slice(start, end));
        start = end + 1;
      }
      pending = data.slice(start);
      if (pending.length > 128 * 1024) throw new Error('Git 输出记录过长');
    });
    if (pending) throw new Error('Git 输出记录不完整');
  }

  async run(args: string[], options: Options = {}): Promise<string> {
    let remaining = options.onPreviewLimit ? 160 * 1024 : 4 * 1024 * 1024;
    let output = '';
    const tooLarge = new Error('Git 输出过大，请缩小工作区范围');
    try {
      const ok = await this.execute(args, chunk => {
        const bytes = Buffer.byteLength(chunk);
        if (bytes > remaining) {
          if (options.onPreviewLimit) {
            const prefix = Buffer.from(chunk).subarray(0, remaining);
            output += new TextDecoder('utf-8', { ignoreBOM: true }).decode(prefix, { stream: true });
          }
          throw tooLarge;
        }
        remaining -= bytes;
        output += chunk;
      }, options);
      return ok ? output : '';
    } catch (error) {
      if (error === tooLarge && options.onPreviewLimit) {
        options.onPreviewLimit();
        return output;
      }
      throw error;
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
      if (disk) return { git: new GitCommand(disk.dir, this.deadline - Date.now(), this.reads), prefix: disk.prefix };
    }
    return { git: this, prefix };
  }
}
