import fs from 'node:fs';
import path from 'node:path';
import { ALLOWED_PI_PACKAGES } from '@pi-go/protocol';

export function isExecutableFile(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findBinInDir(binDir: string, name: string): string | null {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
  for (const ext of exts) {
    const candidate = path.join(binDir, `${name}${ext}`);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function findExecutable(name: string): string | null {
  if (path.isAbsolute(name) || name.includes('/') || name.includes(path.sep)) {
    return isExecutableFile(name) ? path.resolve(name) : null;
  }
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const found = findBinInDir(process.platform === 'win32' ? dir.replace(/^"(.*)"$/, '$1') : dir, name);
    if (found) return path.resolve(found);
  }
  return null;
}

// Node on Windows rejects .cmd/.bat launchers with EINVAL. Run the installed
// JavaScript entry with this Node runtime so paths and RPC args never enter cmd.exe.
export function cliCommand(file: string, args: string[], platform = process.platform): { file: string; args: string[] } {
  if (platform !== 'win32') return { file, args };
  if (/\.[cm]?js$/i.test(file)) return { file: process.execPath, args: [path.resolve(file), ...args] };
  if (!/\.(cmd|bat)$/i.test(file)) return { file, args };

  const shim = path.basename(file) === file ? findExecutable(file) : path.resolve(file);
  if (!shim) throw new Error('找不到命令 ' + file + '，请检查 PATH');
  const dir = path.dirname(shim);
  // Local npm prefixes put the shim in node_modules/.bin, global ones next to node_modules.
  const modules = path.basename(dir).toLowerCase() === '.bin' ? path.dirname(dir) : path.join(dir, 'node_modules');
  const name = path.parse(shim).name.toLowerCase();
  const packages = name === 'npm' ? ['npm']
    : name === 'pi' ? ALLOWED_PI_PACKAGES
    : [];
  for (const pkg of packages) {
    const root = path.join(modules, pkg);
    const manifest = path.join(root, 'package.json');
    if (!fs.existsSync(manifest)) continue;
    const { bin } = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { bin?: string | Record<string, string> };
    const entry = typeof bin === 'string' ? bin : bin?.[name];
    if (!entry || typeof entry !== 'string' || !/\.[cm]?js$/i.test(entry)) continue;
    const script = path.resolve(root, entry);
    const relative = path.relative(root, script);
    if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || !fs.statSync(script, { throwIfNoEntry: false })?.isFile()) continue;
    return { file: process.execPath, args: [script, ...args] };
  }
  throw new Error('无法定位 ' + shim + ' 的 Node.js 入口，请重新安装或直接指定 .exe / .js 文件');
}

// Inspect the actual entry point (including npm shims) without starting another Pi.
export function piCommandPackage(command: ReturnType<typeof cliCommand>): { name: string; version?: string } | undefined {
  const entry = command.file === process.execPath ? command.args[0] : command.file;
  if (!entry) return;
  try {
    let dir = path.dirname(fs.realpathSync(entry));
    for (let depth = 0; depth < 4; depth++) {
      const manifest = path.join(dir, 'package.json');
      if (fs.existsSync(manifest)) {
        const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        if (ALLOWED_PI_PACKAGES.includes(pkg.name)) return { name: pkg.name, version: pkg.version };
      }
      dir = path.dirname(dir);
    }
  } catch {
    // Standalone binaries and custom wrappers can still signal support at runtime.
  }
}

export function piCommandCapabilities(command: ReturnType<typeof cliCommand>) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(piCommandPackage(command)?.version ?? '');
  const major = Number(match?.[1]);
  const minor = Number(match?.[2]);
  return {
    // Unknown wrappers can still advertise agent_settled at runtime.
    agentSettled: major > 0 || minor > 80 || (minor === 80 && Number(match?.[3]) >= 4),
    // Pi 1.3+ restores tools from the transcript, ahead of defaultTools.
    restoresTools: major > 1 || (major === 1 && minor >= 3)
  };
}
