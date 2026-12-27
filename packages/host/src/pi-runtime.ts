import { setTimeout as delay } from 'node:timers/promises';
import { runRuntimeCommand, type ExecRunner, type ExecRunnerResult } from './runtime-command.js';
import { cliCommand, findBinInDir, findExecutable, isExecutableFile, piCommandPackage } from './cli-command.js';
import { installRuntime, recoverRuntime } from './runtime-install.js';
import fs from 'node:fs';
import { desktopRuntimeRoot } from './host-paths.js';
import path from 'node:path';
import {
  compareSemver,
  DEFAULT_PI_PACKAGE,
  extractPiPackageName,
  isValidPiPackageSpec,
  type PiRuntimeInfo,
  type PiUpdateResult
} from '@pi-go/protocol';

export type { ExecRunner, ExecRunnerResult } from './runtime-command.js';

// The managed runtime is one local npm project, including when a user's
// .npmrc defaults to global packages or workspaces. Keep registry, proxy
// and script policy from their existing environment.
const localProject = ['--no-global', '--location=project', '--no-workspaces'];

export interface PiRuntimeManagerOptions {
  configDir: string;
  desktopRuntimeDir?: string;
  execRunner?: ExecRunner;
  canActivate?: () => boolean;
  onActivated?: () => void;
  getShutdownSignal?: () => AbortSignal;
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
  private readonly pending = new Set<Promise<ExecRunnerResult>>();
  private readonly activation: Pick<PiRuntimeManagerOptions, 'canActivate' | 'onActivated'>;
  private inFlightUpdate: { spec: string; result: Promise<PiUpdateResult> } | null = null;

  constructor(opts: PiRuntimeManagerOptions) {
    this.managedDir = path.join(opts.configDir, 'pi-runtime');
    recoverRuntime(this.managedDir);
    this.desktopPiDir = opts.desktopRuntimeDir ?? path.join(desktopRuntimeRoot(), 'pi');
    const runner = opts.execRunner ?? runRuntimeCommand;
    this.exec = async (cmd, args, options) => {
      const signal = opts.getShutdownSignal?.();
      if (signal?.aborted) throw new Error('Host 正在关闭，已取消 Pi 操作');
      const task = runner(cmd, args, { ...options, signal });
      this.pending.add(task);
      try {
        return await task;
      } finally {
        this.pending.delete(task);
      }
    };
    this.activation = { canActivate: opts.canActivate, onActivated: opts.onActivated };
  }

  /** Let cancelled commands exit and release their staging directories
   * before the CLI exits. A stuck OS process must not block shutdown. */
  async drain(): Promise<void> {
    if (!this.pending.size && !this.inFlightUpdate) return;
    await Promise.race([
      Promise.allSettled([...this.pending, this.inFlightUpdate?.result]),
      delay(4000, undefined, { ref: false })
    ]);
  }

  /**
   * Resolves the effective `pi` executable path.
   * Explicit absolute/relative `configuredCommand` paths are honored verbatim (e.g. custom configs or tests).
   * When `configuredCommand` is bare `pi`, prefers Host-managed `<configDir>/pi-runtime` and
   * Desktop-managed `~/.pi-go/runtime/pi` before `PI_BIN` and global `PATH`.
   */
  resolveExecutable(configuredCommand = 'pi'): { path: string; managed: boolean; source: NonNullable<PiRuntimeInfo['source']> } | null {
    const cmd = configuredCommand.trim() || 'pi';
    if (cmd === 'pi') {
      const hostManaged = findBinInDir(path.join(this.managedDir, 'node_modules', '.bin'), 'pi');
      if (hostManaged) return { path: hostManaged, managed: true, source: 'host' };

      const desktopManaged = findBinInDir(path.join(this.desktopPiDir, 'node_modules', '.bin'), 'pi');
      if (desktopManaged) return { path: desktopManaged, managed: true, source: 'desktop' };

      const envPi = (process.env.PI_BIN || '').trim();
      if (envPi && isExecutableFile(envPi)) {
        return { path: envPi, managed: false, source: 'env' };
      }
    }

    const fromPath = findExecutable(cmd);
    return fromPath ? { path: fromPath, managed: false, source: cmd === 'pi' ? 'path' : 'custom' } : null;
  }

  detectPackageName(resolvedPath?: string): string {
    if (!resolvedPath) return DEFAULT_PI_PACKAGE;
    try {
      return piCommandPackage(cliCommand(resolvedPath, []))?.name ?? DEFAULT_PI_PACKAGE;
    } catch {
      // readVersion will report an unusable shim to the caller.
      return DEFAULT_PI_PACKAGE;
    }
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
        const { stdout } = await this.exec(npmBin, [
          'view', packageName, 'version', ...localProject, '--no-json', '--no-update-notifier',
          '--fetch-retries=0', '--fetch-timeout=10000'
        ], { timeoutMs: 15_000 });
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
      ...(resolved ? { binaryPath: resolved.path, source: resolved.source } : {}),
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
    if (this.activation.canActivate?.() === false) return failed('请等待正在运行的会话结束后再更新 Pi');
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
          npm, [
            'install', ...localProject, '--bin-links', '--no-package-lock-only', '--no-dry-run',
            '--no-audit', '--no-fund', '--no-update-notifier', '--no-json', '--prefix', stage, packageSpec
          ],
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
        return { currentVersion, binaryPath: path.join(this.managedDir, path.relative(stage, bin)) };
      }, this.activation);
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
