import { execFile } from 'node:child_process';
import { cliCommand, findBinInDir, findExecutable, isExecutableFile } from './cli-command.js';
import { installRuntime } from './runtime-install.js';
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
  canActivate?: () => boolean;
}

function defaultExecRunner(
  cmd: string,
  args: string[],
  opts?: { timeoutMs?: number; cwd?: string }
): Promise<ExecRunnerResult> {
  return new Promise((resolve, reject) => {
    const command = cliCommand(cmd, args);
    execFile(
      command.file,
      command.args,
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

function extractSemverToken(raw: string): string | undefined {
  const match = raw.match(/^\s*(?:pi(?: version)?[: ]+)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s+\(.*\))?\s*$/im);
  return match?.[1];
}

function verifyInstalledPackage(stage: string, packageSpec: string, actual: string) {
  // A dist-tag (e.g. "latest") is resolved by npm. Verify it against the
  // package installed in this staging directory before swapping runtimes.
  const name = extractPiPackageName(packageSpec);
  let manifest: { name?: unknown; version?: unknown } | null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(stage, 'node_modules', name, 'package.json'), 'utf8'));
  } catch {
    throw new Error('无法读取已下载的 Pi 包信息');
  }
  if (manifest?.name !== name || typeof manifest.version !== 'string') {
    throw new Error(`Pi 包信息不符合预期，需安装 ${name}`);
  }
  if (manifest.version !== actual) {
    throw new Error(`Pi 包信息 v${manifest.version.slice(0, 80)} 与实际运行版本 v${actual} 不一致`);
  }
}

export class PiRuntimeManager {
  readonly managedDir: string;
  readonly desktopPiDir: string;
  private readonly exec: ExecRunner;
  private readonly canActivate: () => boolean;
  private inFlightUpdate: { spec: string; result: Promise<PiUpdateResult> } | null = null;

  constructor(opts: PiRuntimeManagerOptions) {
    this.managedDir = path.join(opts.configDir, 'pi-runtime');
    this.desktopPiDir = opts.desktopRuntimeDir ?? path.join(os.homedir(), '.pi-go', 'runtime', 'pi');
    this.exec = opts.execRunner ?? defaultExecRunner;
    this.canActivate = opts.canActivate ?? (() => true);
  }

  /**
   * Resolves the effective `pi` executable path.
   * Explicit absolute/relative `configuredCommand` paths are honored verbatim (e.g. custom configs or tests).
   * When `configuredCommand` is bare `pi`, prefers Host-managed `<configDir>/pi-runtime` and
   * Desktop-managed `~/.pi-go/runtime/pi` before `PI_BIN` and global `PATH`.
   */
  resolveExecutable(configuredCommand = 'pi'): { path: string; managed: boolean } | null {
    const cmd = configuredCommand.trim() || 'pi';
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

    const fromPath = findExecutable(cmd);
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
    let error = resolved && !currentVersion ? '无法读取 Pi 版本，请检查内核和 Node.js 环境' : undefined;
    if (opts.checkLatest) {
      const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      try {
        const { stdout } = await this.exec(npmBin, ['view', packageName, 'version'], { timeoutMs: 15_000 });
        latestVersion = extractSemverToken(stdout);
        if (!latestVersion) error = '未能识别 npm 返回的最新 Pi 版本';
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
      ...(latestVersion && !error ? { updateAvailable } : {}),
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
    const spec = (opts.packageSpec || '').trim() || `${DEFAULT_PI_PACKAGE}@latest`;
    const failed = (error: string): PiUpdateResult => ({ ok: false, packageSpec: spec, output: '', error });
    if (!isValidPiPackageSpec(spec)) {
      return failed(`不允许的 Pi 包名或版本格式：${spec}（仅允许 @earendil-works/pi-coding-agent 或 @mariozechner/pi-coding-agent）`);
    }
    const cmd = configuredCommand.trim() || 'pi';
    if (cmd !== 'pi') {
      const active = this.resolveExecutable(cmd);
      const managed = findBinInDir(path.join(this.managedDir, 'node_modules', '.bin'), 'pi');
      if (!active || !managed || path.resolve(active.path) !== path.resolve(managed)) {
        return failed('此 Host 配置了自定义 piCommand，请在宿主机更新该命令，或将 piCommand 改回 pi 后重试');
      }
    }
    if (this.inFlightUpdate) {
      return this.inFlightUpdate.spec === spec ? this.inFlightUpdate.result : failed('正在安装其他版本的 Pi，请稍后重试');
    }
    if (!this.canActivate()) return failed('请等待正在运行的会话结束后再更新 Pi');
    const result = this.runInstallOrUpdate(cmd, spec).finally(() => { this.inFlightUpdate = null; });
    this.inFlightUpdate = { spec, result };
    return result;
  }

  private async runInstallOrUpdate(cmd: string, packageSpec: string): Promise<PiUpdateResult> {
    const before = await this.inspect(cmd);
    const previousVersion = before.currentVersion;
    let output = '';
    try {
      const installed = await installRuntime(this.managedDir, async stage => {
        fs.writeFileSync(path.join(stage, 'package.json'), '{"name":"pi-go-managed-pi","private":true}\n');
        const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        const res = await this.exec(
          npm, ['install', '--no-audit', '--no-fund', '--no-update-notifier', '--prefix', stage, packageSpec],
          { timeoutMs: 180_000, cwd: stage }
        );
        output = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n').slice(-4000);

        // Never validate through PATH. That could accidentally run the old Pi,
        // a desktop installation or a global fallback when the new bin is missing.
        const bin = findBinInDir(path.join(stage, 'node_modules', '.bin'), 'pi');
        if (!bin) throw new Error('新安装未提供可运行的 pi 命令');
        const currentVersion = await this.readVersion(bin);
        if (!currentVersion) throw new Error('新安装的 Pi 无法启动或读取版本，请检查 Node.js 环境');
        const expected = packageSpec.match(/@v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/)?.[1];
        if (expected && expected !== currentVersion) throw new Error(`期望 Pi v${expected}，实际为 v${currentVersion}`);
        verifyInstalledPackage(stage, packageSpec, currentVersion);
        if (!this.canActivate()) throw new Error('有会话开始运行，未切换 Pi，请在会话结束后重试');
        return { currentVersion, binaryPath: path.join(this.managedDir, path.relative(stage, bin)) };
      });
      return { ok: true, packageSpec, previousVersion, output, ...installed };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false, previousVersion, packageSpec,
        output: [output, message].filter(Boolean).join('\n').slice(-4000),
        error: `安装/更新 Pi 内核失败：${message.split('\n')[0] || message}`
      };
    }
  }
}
