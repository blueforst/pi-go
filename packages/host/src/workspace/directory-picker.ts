import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { absoluteDir } from '../host-paths.js';

export function listHostDirectory(dir?: string) {
  const target = absoluteDir(dir || os.homedir());
  const directories = fs.readdirSync(target, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith('.'))
    .map(e => ({ name: e.name, path: path.join(target, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { path: target, parent: path.dirname(target), directories };
}

export function createHostDirectory(parentPath: string, input: string) {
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
    fs.mkdirSync(created);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new Error('同名文件或文件夹已存在');
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new Error('父目录已不存在，请重新选择');
    if (code === 'EPERM' || code === 'EACCES') throw new Error('没有权限在此目录创建文件夹');
    throw error;
  }
  return { path: created, name };
}
