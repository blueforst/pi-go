import fs from 'node:fs';
import path from 'node:path';

const PREFIX = '.pi-runtime-update-';
const OWNER = '.pi-go-host-install-v1';
const ID = `${process.pid}-${Math.floor(performance.timeOrigin)}`;

function entry(file: string) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function owner(temp: string): 'active' | 'stopped' | undefined {
  const marker = path.join(temp, OWNER);
  const meta = entry(marker);
  if (!meta?.isFile() || meta.size > 32) return;
  let raw: string;
  try {
    raw = fs.readFileSync(marker, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (raw === '0') return 'stopped';
  const match = /^([1-9]\d{0,9})-\d{13}$/.exec(raw);
  if (!match) return;
  const pid = Number(match[1]);
  // Docker may assign PID 1 to the Host on every restart.
  if (pid === process.pid) return raw === ID ? 'active' : 'stopped';
  try {
    process.kill(pid, 0);
    return 'active';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH' ? 'stopped' : 'active';
  }
}

function release(temp: string) {
  try { fs.writeFileSync(path.join(temp, OWNER), '0'); } catch { /* Retry on next startup. */ }
}

async function cleanup(temp: string) {
  // Keep the marker until the large trees have been removed. Files opened by
  // a Windows worker can delay this until the next startup.
  try {
    for (const name of ['next', 'previous']) {
      await fs.promises.rm(path.join(temp, name), { recursive: true, force: true, maxRetries: 3 });
    }
    await fs.promises.rm(path.join(temp, OWNER), { force: true });
    await fs.promises.rmdir(temp);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      release(temp);
      console.warn('[pi-go] 无法清理安装临时目录', temp, String(err));
    }
  }
}

/** Restore a missing active runtime synchronously, before resolving the first
 * command. Leave unrelated, live and ambiguous installations untouched. */
export function recoverRuntime(destination: string, installing?: string) {
  const root = path.dirname(destination);
  try {
    const stopped = [];
    for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
      if (!dir.name.startsWith(PREFIX) || !dir.isDirectory()) continue;
      const temp = path.join(root, dir.name);
      if (temp === installing) continue;
      const state = owner(temp);
      if (state === 'active') {
        if (installing) throw new Error('其他 Host 正在安装 Pi，请稍后重试');
        return;
      }
      if (state === 'stopped') stopped.push(temp);
    }
    for (const temp of stopped) {
      const previous = path.join(temp, 'previous');
      const backup = entry(previous);
      if (backup) {
        if (!backup.isDirectory()) continue;
        const current = entry(destination);
        if (!current) fs.renameSync(previous, destination);
        else if (!current.isDirectory() || entry(path.join(temp, 'next'))) continue;
      }
      void cleanup(temp);
    }
  } catch (err) {
    if (installing) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[pi-go] 无法恢复 Pi，已保留安装目录', root, String(err));
    }
  }
}

/** Prepare and verify on the same filesystem. No await is allowed between
 * moving the active directory and publishing the replacement or rolling back. */
export async function installRuntime<T>(
  destination: string,
  prepare: (stage: string) => Promise<T>,
  activation?: { canActivate?: () => boolean; onActivated?: () => void }
): Promise<T> {
  const root = path.dirname(destination);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const temp = fs.mkdtempSync(path.join(root, PREFIX));
  const next = path.join(temp, 'next');
  const backup = path.join(temp, 'previous');
  const marker = path.join(temp, OWNER);
  let keepBackup = false;
  try {
    // Register before looking for contenders. Even two simultaneous starts
    // cannot both pass the check while the other install is in progress.
    fs.writeFileSync(marker, ID, { mode: 0o600, flag: 'wx' });
    recoverRuntime(destination, temp);
    fs.mkdirSync(next, { mode: 0o700 });
    const result = await prepare(next);
    const replace = entry(destination);
    if (replace && !replace.isDirectory()) throw new Error('Pi 托管路径不是普通目录，已保留原安装');
    if (activation?.canActivate?.() === false) throw new Error('有会话开始运行，未切换 Pi，请在会话结束后重试');
    if (replace) fs.renameSync(destination, backup);
    try {
      fs.renameSync(next, destination);
    } catch (error) {
      if (replace) {
        try {
          fs.renameSync(backup, destination);
        } catch (restoreError) {
          keepBackup = true;
          throw new Error(`未能恢复旧版本，原安装保留在 ${backup} (${String(restoreError)})`);
        }
      }
      throw error;
    }
    // From the last idle check through the worker refresh, do not yield
    // to another prompt. Cleanup of the old npm tree can take seconds.
    try {
      activation?.onActivated?.();
    } catch (err) {
      // The new directory is already live. Do not report a failed install.
      console.warn('[pi-go] Pi 已更新，刷新会话进程失败', String(err));
    }
    return result;
  } finally {
    if (keepBackup) release(temp);
    else await cleanup(temp);
  }
}
