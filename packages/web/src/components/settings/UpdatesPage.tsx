import { useAppFields } from '../../store/useAppFields';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { useEffect, useState } from 'react';
import {
  ArrowCircleDown,
  ArrowCircleUp,
  ArrowClockwise,
  CaretRight,
  DownloadSimple,
  ShieldCheck,
  WarningCircle
} from '@phosphor-icons/react';
import { DEFAULT_PI_PACKAGE } from '@pi-go/protocol';
import { PiGoLogo } from '../PiGoLogo';

export function UpdatesPage({ onOpenRelayAdmin }: { onOpenRelayAdmin: () => void }) {
  const {
    clientUpdate, hostUpdate, checkClientUpdate, applyClientUpdate, fetchHostUpdateStatus,
    checkHostUpdate, applyHostUpdate, setHostAutoUpdate, hostPiInfo, hostPiLoading, hostPiUpdating,
    hostPiOutput, fetchHostPiInfo, updateHostPi, connectedHostId
  } = useAppFields(
    'clientUpdate', 'hostUpdate', 'checkClientUpdate', 'applyClientUpdate',
    'fetchHostUpdateStatus', 'checkHostUpdate', 'applyHostUpdate', 'setHostAutoUpdate',
    'hostPiInfo', 'hostPiLoading', 'hostPiUpdating', 'hostPiOutput', 'fetchHostPiInfo',
    'updateHostPi', 'connectedHostId'
  );
  const [hostPiSpecDraft, setHostPiSpecDraft] = useState(`${DEFAULT_PI_PACKAGE}@latest`);
  const [hostPiAdvancedOpen, setHostPiAdvancedOpen] = useState(false);

  useEffect(() => {
    if (!connectedHostId) return;
    void fetchHostUpdateStatus();
    void fetchHostPiInfo({ checkLatest: true, silent: true });
  }, [connectedHostId, fetchHostUpdateStatus, fetchHostPiInfo]);

  const platformLabel =
    clientUpdate.platform === 'desktop-tauri'
      ? '桌面端 (Tauri v2)'
      : clientUpdate.platform === 'mobile-capacitor'
        ? '移动端 (Capacitor)'
        : 'Web / PWA';

  const hostStateLabel: Record<string, string> = {
    disabled: '未启用（需配置签名公钥）',
    idle: '已是最新',
    checking: '检查中…',
    available: '发现新版本',
    downloading: '正在下载并验签…',
    staged: '新版本已就绪',
    waiting_idle: '已就绪 · 等待会话空闲后自动重启',
    restarting: '正在切换版本并重启…',
    error: '更新异常'
  };

  const clientActionLabel =
    clientUpdate.phase === 'native_required'
      ? clientUpdate.downloadUrl
        ? '下载新版本安装包'
        : '需要更新原生客户端'
      : clientUpdate.platform === 'desktop-tauri'
        ? '点击安装并重启'
        : clientUpdate.platform === 'mobile-capacitor'
          ? '立即应用热更新'
          : '刷新加载新版本';

  return (
    <div className="space-y-3">
      <div className="dsh-glass-card rounded-[16px] p-4 text-center space-y-2">
        <PiGoLogo size={60} className="mx-auto drop-shadow-sm" />
        <div className="text-lg font-bold">Pi-Go</div>
        <div className="text-xs dsh-text-sec">Web · Mobile (Capacitor) · Desktop (Tauri v2) 统一客户端</div>
        <div className="text-xs font-mono dsh-text-ter">
          v{clientUpdate.currentVersion} ({clientUpdate.currentBuildId}) · {platformLabel}
        </div>
      </div>

      {/* Client Update Card */}
      <div className="space-y-1.5">
        <div className="px-3 text-[12.5px] font-medium dsh-text-sec">客户端更新（经由 Relay 分发）</div>
        <div className="dsh-glass-card rounded-[16px] p-3.5 space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[13.5px] font-semibold">
                {clientUpdate.phase === 'ready'
                  ? `新版本 v${clientUpdate.availableVersion} 已就绪`
                  : clientUpdate.phase === 'downloading'
                    ? `正在后台下载 v${clientUpdate.availableVersion} (${clientUpdate.progressPct ?? 0}%)`
                    : clientUpdate.phase === 'native_required'
                      ? `发现新版本 v${clientUpdate.availableVersion}（需升级原生壳）`
                      : clientUpdate.phase === 'checking'
                        ? '正在向 Relay 检查更新…'
                        : clientUpdate.phase === 'installing'
                          ? '正在应用更新…'
                          : clientUpdate.phase === 'error'
                            ? '检查更新失败'
                            : `当前版本 v${clientUpdate.currentVersion}`}
              </div>
              <div className="text-[11.5px] dsh-text-ter mt-0.5">
                {clientUpdate.platform === 'desktop-tauri'
                  ? '桌面端检测到更新后会自动后台下载并校验 SHA-256，点击即可安装并重启。'
                  : clientUpdate.platform === 'mobile-capacitor'
                    ? '移动端支持从 Relay 热更新 Web 资源包（启动失败自动回滚）；原生壳升级时提供 APK/商店入口。'
                    : 'Web / PWA 端通过 Relay 的 /version.json 自动感知发版，点击刷新即可加载最新版本。'}
              </div>
            </div>
            <button
              type="button"
              onClick={() => void checkClientUpdate({ silent: false })}
              disabled={clientUpdate.phase === 'checking' || clientUpdate.phase === 'downloading'}
              className="dsh-key-btn h-8 px-2.5 text-xs font-medium inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
            >
              <ArrowClockwise
                size={13}
                className={clientUpdate.phase === 'checking' ? 'animate-spin' : ''}
              />
              <span>检查更新</span>
            </button>
          </div>

          {clientUpdate.phase === 'downloading' && (
            <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--dsh-pill-bg)' }}>
              <div
                className="h-full rounded-full transition-all"
                style={{
                  width: `${clientUpdate.progressPct ?? 10}%`,
                  background: 'var(--dsh-accent)'
                }}
              />
            </div>
          )}

          {clientUpdate.notes && (
            <div
              className="text-xs rounded-xl px-3 py-2 dsh-text-sec whitespace-pre-wrap"
              style={{ background: 'var(--dsh-pill-bg)' }}
            >
              {clientUpdate.notes}
            </div>
          )}

          {clientUpdate.lastError && (
            <div
              className="text-xs rounded-xl px-3 py-2 flex items-start gap-1.5"
              style={{
                color: 'var(--dsh-err)',
                background: 'color-mix(in srgb, var(--dsh-err) 10%, transparent)'
              }}
            >
              <WarningCircle size={14} className="shrink-0 mt-0.5" />
              <span className="break-all">{clientUpdate.lastError}</span>
            </div>
          )}

          {(clientUpdate.phase === 'ready' || clientUpdate.phase === 'native_required') && (
            <button
              type="button"
              onClick={() => void applyClientUpdate()}
              className="w-full h-9 rounded-xl text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 pressable"
              style={{ background: 'var(--dsh-accent)' }}
            >
              {clientUpdate.phase === 'native_required' ? (
                <ArrowCircleDown size={15} />
              ) : (
                <ArrowCircleUp size={15} weight="fill" />
              )}
              <span>{clientActionLabel}</span>
            </button>
          )}
        </div>
      </div>

      {/* Host Daemon Self-Update Card */}
      <div className="space-y-1.5">
        <div className="px-3 text-[12.5px] font-medium dsh-text-sec">宿主机 Host 自动更新</div>
        <div className="dsh-glass-card rounded-[16px] overflow-hidden">
          {!connectedHostId || !hostUpdate ? (
            <div className="p-3.5 text-xs dsh-text-ter">
              {connectedHostId ? '正在读取宿主机更新状态…' : '连接宿主机后可查看并管理 Host 自动更新'}
            </div>
          ) : (
            <>
              <div className="p-3.5 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-semibold flex items-center gap-1.5 flex-wrap">
                      <span>
                        Host v{hostUpdate.currentVersion} ({hostUpdate.currentBuildId})
                      </span>
                      <span
                        className="text-[10.5px] font-medium px-2 py-0.5 rounded-full"
                        style={{
                          background:
                            hostUpdate.state === 'error'
                              ? 'color-mix(in srgb, var(--dsh-err) 12%, transparent)'
                              : hostUpdate.state === 'staged' || hostUpdate.state === 'waiting_idle'
                                ? 'color-mix(in srgb, var(--dsh-accent) 14%, transparent)'
                                : 'var(--dsh-pill-bg)',
                          color:
                            hostUpdate.state === 'error'
                              ? 'var(--dsh-err)'
                              : hostUpdate.state === 'staged' || hostUpdate.state === 'waiting_idle'
                                ? 'var(--dsh-accent)'
                                : 'var(--dsh-text-sec)'
                        }}
                      >
                        {hostStateLabel[hostUpdate.state] ?? hostUpdate.state}
                      </span>
                    </div>
                    <div className="text-[11.5px] dsh-text-ter mt-1 flex items-center gap-2 flex-wrap">
                      <span className="inline-flex items-center gap-1">
                        <ShieldCheck size={13} />
                        {hostUpdate.trustMode === 'signed'
                          ? `离线验签公钥：${hostUpdate.trustedPublicKeysCount} 把`
                          : 'Relay 直信模式（SHA-256 校验）'}
                      </span>
                      <span>·</span>
                      <span>
                        {hostUpdate.managedBySupervisor ? 'Supervisor 托管（支持自动切换回滚）' : '单进程模式（需以 supervisor 运行以自动重启）'}
                      </span>
                      {hostUpdate.relayManaged && (
                        <>
                          <span>·</span>
                          <span>
                            Relay 中枢策略：
                            {hostUpdate.relayPolicyMode === 'paused'
                              ? '已暂停'
                              : hostUpdate.relayPolicyMode === 'manual'
                                ? '仅通知'
                                : '自动调度'}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void checkHostUpdate(false)}
                    disabled={hostUpdate.state === 'checking' || hostUpdate.state === 'downloading'}
                    className="dsh-key-btn h-8 px-2.5 text-xs font-medium inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
                  >
                    <ArrowClockwise
                      size={13}
                      className={hostUpdate.state === 'checking' ? 'animate-spin' : ''}
                    />
                    <span>检查</span>
                  </button>
                </div>

                {hostUpdate.rollbackFrom && (
                  <div
                    className="text-xs rounded-xl px-3 py-2 flex items-start gap-1.5"
                    style={{
                      color: 'var(--dsh-warn)',
                      background: 'color-mix(in srgb, var(--dsh-warn) 12%, transparent)'
                    }}
                  >
                    <WarningCircle size={14} className="shrink-0 mt-0.5" />
                    <span>
                      版本 <code className="font-mono">{hostUpdate.rollbackFrom}</code> 上次启动失败，Supervisor 已自动回滚至当前稳定版本。
                    </span>
                  </div>
                )}

                {hostUpdate.lastError && (
                  <div
                    className="text-xs rounded-xl px-3 py-2 flex items-start gap-1.5"
                    style={{
                      color: 'var(--dsh-err)',
                      background: 'color-mix(in srgb, var(--dsh-err) 10%, transparent)'
                    }}
                  >
                    <WarningCircle size={14} className="shrink-0 mt-0.5" />
                    <span className="break-all">{hostUpdate.lastError}</span>
                  </div>
                )}

                {hostUpdate.managedBySupervisor && (hostUpdate.state === 'staged' ||
                  hostUpdate.state === 'waiting_idle' ||
                  hostUpdate.state === 'available') && (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void applyHostUpdate(hostUpdate.state === 'waiting_idle')}
                      className="flex-1 h-8 rounded-xl text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 pressable"
                      style={{ background: 'var(--dsh-accent)' }}
                    >
                      <ArrowCircleUp size={14} weight="fill" />
                      <span>
                        {hostUpdate.state === 'waiting_idle'
                          ? `强制立即切换至 v${hostUpdate.stagedVersion}`
                          : `立即应用 v${hostUpdate.stagedVersion || hostUpdate.availableVersion} 并重启`}
                      </span>
                    </button>
                  </div>
                )}
              </div>

              <div className="dsh-settings-divider" />
              {hostUpdate.relayManaged ? (
                <button
                  type="button"
                  onClick={onOpenRelayAdmin}
                  className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left pressable dsh-row"
                >
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium">由 Relay 中枢统一调度</div>
                    <div className="text-[11px] dsh-text-ter mt-0.5">
                      当前更新模式与滚动策略由 Relay 统一控制（可通过 CLI 或点击进入 Relay 中枢管理）
                    </div>
                  </div>
                  <CaretRight size={15} className="dsh-text-ter shrink-0" />
                </button>
              ) : (
                <button
                  aria-pressed={hostUpdate.autoUpdate}
                  type="button"
                  onClick={() => void setHostAutoUpdate(!hostUpdate.autoUpdate)}
                  className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left pressable dsh-row"
                >
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium">空闲时自动更新宿主机</div>
                    <div className="text-[11px] dsh-text-ter mt-0.5">
                      收到 Relay 更新后在所有 Pi 会话空闲时自动切换重启（启动失败自动回滚）
                    </div>
                  </div>
                  <ToggleSwitch on={hostUpdate.autoUpdate} />
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Connected Host Pi Kernel Card */}
      <div className="space-y-1.5">
        <div className="px-3 text-[12.5px] font-medium dsh-text-sec">宿主机 Pi 内核</div>
        <div className="dsh-glass-card rounded-[16px] p-3.5 space-y-2.5">
          {!connectedHostId ? (
            <div className="text-xs dsh-text-ter">连接宿主机后可查看并管理宿主机 Pi 内核版本</div>
          ) : (
            <>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold flex items-center gap-1.5 flex-wrap">
                    <span>
                      Pi {hostPiInfo?.currentVersion ? `v${hostPiInfo.currentVersion}` : hostPiInfo?.installed ? '已安装' : hostPiLoading ? '检测中…' : '未检测到'}
                    </span>
                    {hostPiInfo?.updateAvailable && hostPiInfo.latestVersion ? (
                      <span
                        className="text-[10.5px] font-medium px-2 py-0.5 rounded-full"
                        style={{
                          background: 'color-mix(in srgb, var(--dsh-accent) 14%, transparent)',
                          color: 'var(--dsh-accent)'
                        }}
                      >
                        可更新至 v{hostPiInfo.latestVersion}
                      </span>
                    ) : hostPiInfo?.installed && hostPiInfo.updateAvailable === false ? (
                      <span
                        className="text-[10.5px] font-medium px-2 py-0.5 rounded-full"
                        style={{
                          background: 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)',
                          color: 'var(--dsh-ok)'
                        }}
                      >
                        已是最新
                      </span>
                    ) : hostPiLoading ? (
                      <span
                        className="text-[10.5px] font-medium px-2 py-0.5 rounded-full"
                        style={{
                          background: 'var(--dsh-pill-bg)',
                          color: 'var(--dsh-text-sec)'
                        }}
                      >
                        检查中…
                      </span>
                    ) : null}
                  </div>
                  <div className="text-[11.5px] dsh-text-ter mt-0.5 break-all font-mono">
                    {hostPiInfo?.binaryPath
                      ? `${hostPiInfo.managed ? '宿主机持久化托管 · ' : '系统路径 · '}${hostPiInfo.binaryPath}`
                      : `包源：${hostPiInfo?.packageName || DEFAULT_PI_PACKAGE}`}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={hostPiLoading || hostPiUpdating}
                  onClick={() =>
                    void fetchHostPiInfo({
                      checkLatest: true,
                      packageName: hostPiSpecDraft.trim() || undefined
                    })
                  }
                  className="dsh-key-btn h-8 px-2.5 text-xs font-medium inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
                >
                  <ArrowClockwise size={13} className={hostPiLoading ? 'animate-spin' : ''} />
                  <span>检查</span>
                </button>
              </div>

              {(hostPiUpdating || (hostPiInfo && (!hostPiInfo.installed || hostPiInfo.updateAvailable))) && (
                <button
                  type="button"
                  disabled={hostPiUpdating}
                  onClick={() => void updateHostPi(hostPiSpecDraft.trim() || undefined)}
                  className="w-full h-9 rounded-xl text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 pressable disabled:opacity-50"
                  style={{ background: 'var(--dsh-accent)' }}
                >
                  {hostPiInfo?.installed ? (
                    <ArrowCircleUp size={15} weight="fill" className={hostPiUpdating ? 'animate-pulse' : ''} />
                  ) : (
                    <DownloadSimple size={14} className={hostPiUpdating ? 'animate-pulse' : ''} />
                  )}
                  <span>
                    {hostPiUpdating
                      ? '正在更新 Pi 内核…'
                      : !hostPiInfo?.installed
                        ? '一键安装 Pi 内核'
                        : hostPiInfo.latestVersion
                          ? `更新 Pi 内核至 v${hostPiInfo.latestVersion}`
                          : '更新 Pi 内核'}
                  </span>
                </button>
              )}

              <button
                type="button"
                onClick={() => setHostPiAdvancedOpen((v) => !v)}
                className="text-[11.5px] dsh-text-ter hover:underline inline-flex items-center gap-1"
              >
                <CaretRight size={11} className={`dsh-chevron ${hostPiAdvancedOpen ? 'rotate-90' : ''}`} />
                <span>自定义包源 / 指定版本</span>
              </button>

              {hostPiAdvancedOpen && (
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={hostPiSpecDraft}
                    onChange={(e) => setHostPiSpecDraft(e.target.value)}
                    placeholder={`${DEFAULT_PI_PACKAGE}@latest`}
                    className="flex-1 min-w-0 rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
                    style={{ background: 'var(--dsh-pill-bg)' }}
                  />
                  <button
                    type="button"
                    disabled={hostPiUpdating}
                    onClick={() => void updateHostPi(hostPiSpecDraft.trim() || undefined)}
                    className="dsh-key-btn h-8 px-2.5 text-xs font-medium shrink-0 disabled:opacity-50"
                  >
                    {hostPiUpdating ? '安装中…' : '安装指定版本'}
                  </button>
                </div>
              )}

              {hostPiInfo?.error && (
                <div
                  className="text-xs rounded-xl px-3 py-2 flex items-start gap-1.5"
                  style={{
                    color: 'var(--dsh-err)',
                    background: 'color-mix(in srgb, var(--dsh-err) 10%, transparent)'
                  }}
                >
                  <WarningCircle size={14} className="shrink-0 mt-0.5" />
                  <span className="break-all">{hostPiInfo.error}</span>
                </div>
              )}

              {hostPiOutput && (
                <pre
                  className="text-[11px] font-mono dsh-text-sec whitespace-pre-wrap break-all max-h-32 overflow-y-auto quiet-scroll rounded-xl p-2 select-text"
                  style={{ background: 'var(--dsh-pill-bg)' }}
                >
                  {hostPiOutput}
                </pre>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
