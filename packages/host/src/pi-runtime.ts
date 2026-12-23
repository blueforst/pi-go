import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compareSemver,
  DEFAULT_PI_PACKAGE,
  extractPiPackageName,
  isValidPiPackageSpec,
  type PiRuntimeInfo,
  type PiUpdateResult
} from '@pi-go/protocol';

export interface ExecRunnerResult {
  stdout: string;
  stderr: string;
}

export type ExecRunner = (
  cmd: string,
  args: string[],
  opts?: { timeoutMs?: number; cwd?: string }
) => Promise<ExecRunnerResult>;

export interface PiRuntimeManagerOptions {
  configDir: string;
  desktopRuntimeDir?: string;
  execRunner?: ExecRunner;
}

function defaultExecRunner(
  cmd: string,
  args: string[],
  opts?: { timeoutMs?: number; cwd?: string }
): Promise<ExecRunnerResult> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        cwd: opts?.cwd,
        timeout: opts?.timeoutMs ?? 15_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = [stderr?.trim(), stdout?.trim(), err.message].filter(Boolean).join('\n');
          reject(new Error(detail || `Command failed: ${cmd}`));
          return;
        }
        resolve({ stdout: stdout || '', stderr: stderr || '' });
      }
    );
  });
}

function isExecutableFile(filePath: string): boolean {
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

function findBinInDir(binDir: string, name: string): string | null {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
  for (const ext of exts) {
    const candidate = path.join(binDir, `${name}${ext}`);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function findCommandOnPath(name: string): string | null {
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const found = findBinInDir(dir, name);
    if (found) return found;
  }
  return null;
}

function extractSemverToken(raw: string): string | undefined {
  const match = raw.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
  return match?.[1];
}

export class PiRuntimeManager {
  readonly managedDir: string;
  readonly desktopPiDir: string;
  private readonly exec: ExecRunner;
  private inFlightUpdate: Promise<PiUpdateResult> | null = null;

  constructor(opts: PiRuntimeManagerOptions) {
    this.managedDir = path.join(opts.configDir, 'pi-runtime');
    this.desktopPiDir = opts.desktopRuntimeDir ?? path.join(os.homedir(), '.pi-go', 'runtime', 'pi');
    this.exec = opts.execRunner ?? defaultExecRunner;
  }

  /**
   * Resolves the effective `pi` executable path.
   * Explicit absolute/relative `configuredCommand` paths are honored verbatim (e.g. custom configs or tests).
   * When `configuredCommand` is bare `pi`, prefers Host-managed `<configDir>/pi-runtime` and
   * Desktop-managed `~/.pi-go/runtime/pi` before `PI_BIN` and global `PATH`.
   */
  resolveExecutable(configuredCommand = 'pi'): { path: string; managed: boolean } | null {
    const cmd = configuredCommand.trim() || 'pi';
    if (path.isAbsolute(cmd) || cmd.includes('/') || cmd.includes('\\')) {
      return isExecutableFile(cmd) ? { path: cmd, managed: false } : null;
    }

    if (cmd === 'pi') {
      const hostManaged = findBinInDir(path.join(this.managedDir, 'node_modules', '.bin'), 'pi');
      if (hostManaged) return { path: hostManaged, managed: true };

      const desktopManaged = findBinInDir(path.join(this.desktopPiDir, 'node_modules', '.bin'), 'pi');
      if (desktopManaged) return { path: desktopManaged, managed: true };

      const envPi = (process.env.PI_BIN || '').trim();
      if (envPi && isExecutableFile(envPi)) {
        return { path: envPi, managed: false };
      }
    }

    const fromPath = findCommandOnPath(cmd);
    return fromPath ? { path: fromPath, managed: false } : null;
  }

  detectPackageName(resolvedPath?: string): string {
    const pkgJsonCandidates = [
      path.join(this.managedDir, 'package.json'),
      path.join(this.desktopPiDir, 'package.json')
    ];
    for (const file of pkgJsonCandidates) {
      try {
        if (!fs.existsSync(file)) continue;
        const pkg = JSON.parse(fs.readFileSync(file, 'utf8')) as { dependencies?: Record<string, string> };
        const deps = Object.keys(pkg.dependencies ?? {});
        if (deps.includes('@earendil-works/pi-coding-agent')) return '@earendil-works/pi-coding-agent';
        if (deps.includes('@mariozechner/pi-coding-agent')) return '@mariozechner/pi-coding-agent';
      } catch {
        // ignore
      }
    }
    if (resolvedPath) {
      try {
        const real = fs.realpathSync(resolvedPath);
        if (real.includes('@mariozechner')) return '@mariozechner/pi-coding-agent';
        if (real.includes('@earendil-works')) return '@earendil-works/pi-coding-agent';
      } catch {
        // ignore
      }
    }
    return DEFAULT_PI_PACKAGE;
  }

  async readVersion(binaryPath: string): Promise<string | undefined> {
    try {
      const { stdout, stderr } = await this.exec(binaryPath, ['--version'], { timeoutMs: 8_000 });
      return extractSemverToken(`${stdout}\n${stderr}`);
    } catch {
      return undefined;
    }
  }

  async inspect(
    configuredCommand = 'pi',
    opts: { checkLatest?: boolean; packageName?: string } = {}
  ): Promise<PiRuntimeInfo> {
    const resolved = this.resolveExecutable(configuredCommand);
    const packageName = opts.packageName ? extractPiPackageName(opts.packageName) : this.detectPackageName(resolved?.path);
    const checkedAt = new Date().toISOString();

    let currentVersion: string | undefined;
    if (resolved) {
      currentVersion = await this.readVersion(resolved.path);
    }

    let latestVersion: string | undefined;
    let error: string | undefined;
    if (opts.checkLatest) {
      const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      try {
        const { stdout } = await this.exec(npmBin, ['view', packageName, 'version'], { timeoutMs: 15_000 });
        latestVersion = extractSemverToken(stdout) ?? (stdout.trim() || undefined);
      } catch (err) {
        error = `查询 npm 最新版本失败：${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const updateAvailable = Boolean(
      latestVersion && (!currentVersion || compareSemver(latestVersion, currentVersion) > 0)
    );

    return {
      installed: Boolean(resolved),
      packageName,
      ...(currentVersion ? { currentVersion } : {}),
      ...(latestVersion ? { latestVersion } : {}),
      ...(opts.checkLatest ? { updateAvailable } : {}),
      ...(resolved ? { binaryPath: resolved.path } : {}),
      managed: Boolean(resolved?.managed),
      managedDir: this.managedDir,
      checkedAt,
      ...(error ? { error } : {})
    };
  }

  async installOrUpdate(
    configuredCommand = 'pi',
    opts: { packageSpec?: string } = {}
  ): Promise<PiUpdateResult> {
    if (this.inFlightUpdate) return this.inFlightUpdate;
    this.inFlightUpdate = this.runInstallOrUpdate(configuredCommand, opts).finally(() => {
      this.inFlightUpdate = null;
    });
    return this.inFlightUpdate;
  }

  private async runInstallOrUpdate(
    configuredCommand: string,
    opts: { packageSpec?: string }
  ): Promise<PiUpdateResult> {
    const rawSpec = (opts.packageSpec || '').trim() || `${DEFAULT_PI_PACKAGE}@latest`;
    if (!isValidPiPackageSpec(rawSpec)) {
      return {
        ok: false,
        packageSpec: rawSpec,
        output: '',
        error: `不允许的 Pi 包名或版本格式：${rawSpec}（仅允许 @earendil-works/pi-coding-agent 或 @mariozechner/pi-coding-agent）`
      };
    }

    const before = await this.inspect(configuredCommand, { checkLatest: false });

    fs.mkdirSync(this.managedDir, { recursive: true, mode: 0o755 });
    const pkgJsonPath = path.join(this.managedDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) {
      fs.writeFileSync(
        pkgJsonPath,
        JSON.stringify({ name: 'pi-go-managed-pi', private: true }, null, 2) + '\n',
        { mode: 0o644 }
      );
    }

    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    let output = '';
    try {
      const res = await this.exec(
        npmBin,
        ['install', '--no-audit', '--no-fund', '--prefix', this.managedDir, rawSpec],
        { timeoutMs: 180_000, cwd: this.managedDir }
      );
      output = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n').slice(-4000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        previousVersion: before.currentVersion,
        packageSpec: rawSpec,
        output: msg.slice(-4000),
        error: `安装/更新 Pi 内核失败：${msg.split('\n')[0] || msg}`
      };
    }

    const after = await this.inspect(configuredCommand, { checkLatest: false });
    if (!after.installed) {
      return {
        ok: false,
        previousVersion: before.currentVersion,
        packageSpec: rawSpec,
        output,
        error: 'npm 安装已完成，但未能定位到可执行 pi 文件'
      };
    }

    return {
      ok: true,
      previousVersion: before.currentVersion,
      currentVersion: after.currentVersion,
      packageSpec: rawSpec,
      binaryPath: after.binaryPath,
      output
    };
  }
}
