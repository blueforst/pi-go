import fs from 'node:fs';
import path from 'node:path';

// Only a missing registry is empty. Returning [] or {} for any other
// read failure would let the next mutation silently replace all prior data.
export function readRegistry<T>(filePath: string, empty: T, valid: (value: T) => boolean): T {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty;
    throw new Error(`HOST_STORE_UNREADABLE: 无法读取 ${filePath}，请检查磁盘和权限`, { cause: error });
  }
  return parseRegistry(filePath, raw, empty, valid);
}

export function parseRegistry<T>(filePath: string, raw: string | null, empty: T, valid: (value: T) => boolean): T {
  if (raw === null) return empty;
  try {
    const value = JSON.parse(raw.replace(/^\uFEFF/, '')) as T;
    if (!valid(value)) throw new Error('Invalid registry contents');
    return value;
  } catch (error) {
    throw new Error(`HOST_STORE_INVALID: 数据损坏，请检查或从备份恢复 ${filePath}`, { cause: error });
  }
}

export function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* keep the original error */ }
    throw error;
  }
}
