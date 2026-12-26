import fs from 'node:fs';
import path from 'node:path';

/** Prepare and verify on the same filesystem. No await is allowed between
 * moving the active directory and publishing the replacement or rolling back. */
export async function installRuntime<T>(
  destination: string,
  prepare: (stage: string) => Promise<T>
): Promise<T> {
  const root = path.dirname(destination);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const temp = fs.mkdtempSync(path.join(root, '.pi-runtime-update-'));
  const next = path.join(temp, 'next');
  const backup = path.join(temp, 'previous');
  let keepBackup = false;
  try {
    fs.mkdirSync(next, { mode: 0o700 });
    const result = await prepare(next);
    const replace = fs.existsSync(destination);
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
    return result;
  } finally {
    if (!keepBackup) {
      // An old Windows worker may still have files open. A cleanup failure
      // must not turn an already committed installation into a failed update.
      await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 3 })
        .catch(err => console.warn('[pi-go] 无法清理安装临时目录', temp, String(err)));
    }
  }
}
