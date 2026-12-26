import { DownloadSimple } from '@phosphor-icons/react';
import { compareSemver, type DesktopEnvStatus } from '@pi-go/protocol';

function Tool({ name, version, path, managed, minimum, automatic, agentOverride }: {
  name: string; version?: string; path?: string; managed?: boolean; minimum?: string; automatic: boolean; agentOverride?: boolean;
}) {
  const outdated = version && minimum && compareSemver(version, minimum) < 0;
  const ready = version && !outdated;
  const color = ready ? 'var(--dsh-ok)' : 'var(--dsh-warn)';
  const source = managed ? 'Pi-Go 托管' : agentOverride ? 'Pi 工具目录' : '本机环境';
  const need = outdated ? `需要 ${minimum} 或更高版本` : '';
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-[11px] tabular"
      style={{ color, background: `color-mix(in srgb, ${color} 10%, transparent)` }}
      title={[need, path && `${source} · ${path}`].filter(Boolean).join('\n')}
    >
      <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
      {name} {version ? `v${version}` : agentOverride ? '无法运行' : automatic ? '待配置' : '未检测到'}
      {outdated ? ' · 需升级' : ready && managed ? ' · 托管' : ''}
    </span>
  );
}

export function InstallationProgress({ progress, onCancel }: {
  progress: string; onCancel: (() => void) | null;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <p role="status" className="text-xs dsh-text-sec flex items-center gap-2 break-all">
        <span aria-hidden="true" className="quiet-arc shrink-0" style={{ width: 12, height: 12 }} />
        {progress}
      </p>
      {onCancel && (
        <button type="button" onClick={onCancel} className="dsh-key-btn h-8 px-2.5 text-xs font-semibold shrink-0">
          取消安装
        </button>
      )}
    </div>
  );
}

export function RuntimeDependencies({ env, progress, busy, onRepair, onCancel }: {
  env: DesktopEnvStatus | null; progress: string; busy: boolean; onRepair: () => void;
  onCancel: (() => void) | null;
}) {
  const automatic = env?.dependenciesReady !== undefined;
  const canRepair = env?.canRepairDependencies && (env.hostInstalled || env.piInstalled ||
    env.hostPath || env.piPath || env.nodeManaged || env.gitManaged);
  return (
    <>
      {env && (
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="本机依赖">
          <Tool name="Node" version={env.nodeVersion} path={env.nodePath} managed={env.nodeManaged}
            minimum="22.19.0" automatic={automatic} />
          <Tool name="npm" version={env.npmVersion} automatic={automatic} />
          {automatic && (
            <>
              <Tool name="Git" version={env.gitVersion} path={env.gitPath} managed={env.gitManaged}
                minimum="2.23.0" automatic />
              {(env.bashPath || env.bashVersion || !env.dependenciesReady) && (
                <Tool name="Bash" version={env.bashVersion} path={env.bashPath} automatic />
              )}
              {env.searchTools?.map(tool => <Tool key={tool.name} {...tool} automatic />)}
            </>
          )}
        </div>
      )}
      {progress ? (
        <InstallationProgress progress={progress} onCancel={onCancel} />
      ) : canRepair && !env?.dependenciesReady ? (
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs leading-relaxed dsh-text-sec">
            将补齐缺少或版本过低的工具，保留现有 Host 和 Pi。
          </p>
          <button
            type="button"
            className="dsh-key-btn h-8 px-2.5 text-xs font-semibold inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
            style={{ color: 'var(--dsh-accent)', background: 'color-mix(in srgb, var(--dsh-accent) 10%, transparent)' }}
            disabled={busy}
            onClick={onRepair}
          >
            <DownloadSimple size={14} aria-hidden="true" />
            <span>补齐依赖</span>
          </button>
        </div>
      ) : env && automatic && !env.dependenciesReady ? (
        <p className="text-xs leading-relaxed dsh-text-sec">
          安装 Host 或 Pi 时会自动补齐依赖。缺少的工具会下载到托管目录，仅供 Pi-Go 使用，无需修改系统环境变量。
        </p>
      ) : env && !automatic && (!env.npmInstalled || !env.nodeVersion || compareSemver(env.nodeVersion, '22.19.0') < 0) ? (
        <p className="text-xs leading-relaxed dsh-text-sec">当前桌面端需要手动安装 Node.js 22.19.0 或更高版本及 npm。</p>
      ) : null}
    </>
  );
}
