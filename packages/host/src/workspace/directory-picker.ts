import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HostDirectoryListing, WorkspaceListOptions } from '@pi-go/protocol';
import { absoluteDir } from '../host-paths.js';
import { directoryPage, type WorkspaceDirectoryCache } from './directory-pages.js';

export async function listHostDirectory(
  dir?: string, options: WorkspaceListOptions = {}, cache?: WorkspaceDirectoryCache
): Promise<HostDirectoryListing> {
  const target = absoluteDir(dir || os.homedir());
  const real = await fs.realpath(target);
  const { items, total, offset, snapshotId } = await directoryPage(target, real, options, cache, 'picker');
  const directories = items.map(({ name }) => ({ name, path: path.join(target, name) }));
  return { path: target, parent: path.dirname(target), directories, offset, totalEntries: total, ...(snapshotId && { snapshotId }) };
}

export async function createHostDirectory(parentPath: string, input: string) {
  const name = input.trim();
  if (!parentPath.trim()) throw new Error('请选择父目录');
  if (!name || name === '.' || name === '..' || path.basename(name) !== name || name.includes('\0')) {
    throw new Error('请输入单个文件夹名称，不能包含路径');
  }
  if (process.platform === 'win32' && (
    /[<>:"|?*\x00-\x1f]|\.$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  )) throw new Error('请使用有效的 Windows 文件夹名称');

  const created = path.join(absoluteDir(parentPath), name);
  try {
    // One mkdir both detects collisions and leaves a removed parent alone.
    await fs.mkdir(created);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new Error('同名文件或文件夹已存在');
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new Error('父目录已不存在，请重新选择');
    if (code === 'EPERM' || code === 'EACCES') throw new Error('没有权限在此目录创建文件夹');
    throw error;
  }
  return { path: created, name };
}
