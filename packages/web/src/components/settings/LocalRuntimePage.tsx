import { useAppFields, useHostInfo } from '../../store/useAppFields';
import { usePairingAttempt } from '../usePairingAttempt';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { RuntimeDependencies } from './RuntimeDependencies';
import { LocalPiSource } from './PiRuntimeSource';
import { PiPackageField, usePiPackage } from './PiPackageField';
import { useEffect, useState } from 'react';
import {
  ArrowCircleUp,
  ArrowClockwise,
  CaretRight,
  DownloadSimple,
  Play,
  Stop,
  TerminalWindow,
  WarningCircle
} from '@phosphor-icons/react';
import { compareSemver, DEFAULT_PI_PACKAGE, hashShortCode } from '@pi-go/protocol';
import { DEFAULT_HOST_LISTEN_PORT } from '../../lib/platform';
import { isLocalHostRoute, localHostPort } from '../../lib/connectionAddress';
import { platformBridge } from '../../lib/runtime';

function HostBuildInfo({ installed, bundled }: { installed?: string | null; bundled?: string | null }) {
  if (!installed && !bundled) return null;
  const same = installed && installed === bundled;
  return (
    <div className="mt-1.5 space-y-1 text-[11px] dsh-text-sec leading-relaxed">
      <div className="flex flex-wrap gap-x-3 gap-y-0.5">
        {installed && <span>已安装构建 <code className="break-all">{installed}</code></span>}
        {same
          ? <span style={{ color: 'var(--dsh-ok)' }}>与内置包一致</span>
          : bundled && <span>内置构建 <code className="break-all">{bundled}</code></span>}
      </div>
      {installed && bundled && !same && (
        <p className="flex items-start gap-1.5 rounded-lg px-2 py-1.5" style={{ background: 'var(--dsh-pill-bg)' }}>
          <WarningCircle size={14} className="shrink-0 mt-0.5" style={{ color: 'var(--dsh-warn)' }} />
          <span>本机 Host 与内置包的构建不同。可继续使用当前构建。如需切换，请在 Host 停止后选择「重新安装内置 Host」。</span>
        </p>
      )}
    </div>
  );
}

export function LocalRuntimePage() {
  const {
    hosts, relayUrl, desktopEnv, desktopEnvLoading, desktopRuntimeTask, repairDesktopDependencies,
    desktopInstallLog, desktopInstallProgress, desktopInstallCancel, fetchDesktopEnvStatus, installDesktopLocalHost, installOrUpdateDesktopPi,
    pairHost, startDesktopLocalHost, stopDesktopLocalHost, desktopHostStartError, showToast
  } = useAppFields(
    'hosts', 'relayUrl', 'desktopEnv', 'desktopEnvLoading', 'desktopRuntimeTask', 'repairDesktopDependencies',
    'desktopInstallLog', 'desktopInstallProgress', 'desktopInstallCancel', 'fetchDesktopEnvStatus', 'installDesktopLocalHost',
    'installOrUpdateDesktopPi', 'pairHost', 'startDesktopLocalHost',
    'stopDesktopLocalHost', 'desktopHostStartError', 'showToast'
  );
  const host = useHostInfo();
  const savedLocalPort = localHostPort(host?.relayUrl || '') ??
    localHostPort(hosts.find((h) => isLocalHostRoute(h.relayUrl || ''))?.relayUrl || '') ?? DEFAULT_HOST_LISTEN_PORT;
  const isDesktop = platformBridge.kind === 'desktop-tauri';
  const pi = usePiPackage(desktopEnv?.piPackage);
  const [desktopPiGlobal, setDesktopPiGlobal] = useState(false);
  const installPi = () => void installOrUpdateDesktopPi({ packageSpec: pi.spec, globalInstall: desktopPiGlobal });
  const media = desktopEnv?.offlinePiVersion;
  const offlineVersion = media && !desktopPiGlobal && pi.latest === `${DEFAULT_PI_PACKAGE}@latest` &&
    (!pi.explicit || pi.spec === `${DEFAULT_PI_PACKAGE}@${media}`) ? media : undefined;
  const installOffline = () => void installOrUpdateDesktopPi({
    packageSpec: `${DEFAULT_PI_PACKAGE}@${offlineVersion}`, offline: true
  });
  const preferOffline = Boolean(offlineVersion && !desktopEnv?.piInstalled);
  const [desktopHostSpecDraft, setDesktopHostSpecDraft] = useState('');
  const [desktopHostPortDraft, setDesktopHostPortDraft] = useState('');
  const [desktopHostRelayDraft, setDesktopHostRelayDraft] = useState('');
  const [desktopHostSecretDraft, setDesktopHostSecretDraft] = useState('');
  const [desktopAdvancedOpen, setDesktopAdvancedOpen] = useState(false);
  const { begin } = usePairingAttempt();
  const [pairingLocal, setPairingLocal] = useState(false);
  const runtimeBusy = Boolean(desktopRuntimeTask) || pairingLocal;
  const installingHost = desktopRuntimeTask === 'host';
  const installingPi = desktopRuntimeTask === 'pi';
  const switchingHost = desktopRuntimeTask === 'start' || desktopRuntimeTask === 'stop';
  const [hostFromRelay, setHostFromRelay] = useState(false);
  const [hostDownloadRelay, setHostDownloadRelay] = useState('');
  const nodeTooOld = Boolean(desktopEnv?.nodeVersion && compareSemver(desktopEnv.nodeVersion, '22.0.0') < 0);
  const automatic = desktopEnv?.dependenciesReady !== undefined;
  const missingStatus = desktopEnv ? '未安装' : desktopEnvLoading ? '检测中' : '未检测';
  const recheck = () => void fetchDesktopEnvStatus({
    checkLatest: true, piPackage: pi.valid ? pi.explicit : undefined
  });

  useEffect(() => {
    if (desktopEnv?.hostRunning) {
      setDesktopHostSecretDraft('');
      setDesktopHostRelayDraft('');
    }
  }, [desktopEnv?.hostRunning]);

  const connectLocalHost = async () => {
    if (!platformBridge.pairLocalHost || pairingLocal) return;
    const signal = begin();
    setPairingLocal(true);
    try {
      const pair = await platformBridge.pairLocalHost();
      if (signal.aborted) return;
      if (!isLocalHostRoute(pair.directUrl) || !pair.hostSignPub) throw new Error('本机 Host 返回的配对信息无效');
      await pairHost({
        signal,
        relayUrl: pair.directUrl,
        credentialHash: hashShortCode(pair.code),
        expectedHostSignPub: pair.hostSignPub,
        onPaired: () => setPairingLocal(false),
        onError: (message) => {
          setPairingLocal(false);
          showToast(message);
        }
      });
    } catch (err) {
      if (signal.aborted) return;
      setPairingLocal(false);
      showToast(`本机连接失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  useEffect(() => {
    if (isDesktop) void fetchDesktopEnvStatus({ checkLatest: true, silent: true });
  }, [isDesktop, fetchDesktopEnvStatus]);

  return (
    <div className="space-y-3">
      {/* Runtime Prerequisites */}
      <div className="dsh-glass-card rounded-[16px] p-3.5 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[13.5px] font-semibold">本机运行环境</div>
            <div className="text-[11.5px] dsh-text-ter mt-0.5 truncate font-mono">
              托管目录：{desktopEnv?.runtimeDir || '~/.pi-go/runtime'}
            </div>
          </div>
          <button
            type="button"
            onClick={recheck}
            disabled={desktopEnvLoading || runtimeBusy}
            className="dsh-key-btn h-8 px-2.5 text-xs font-medium inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
          >
            <ArrowClockwise size={13} className={desktopEnvLoading ? 'animate-spin' : ''} />
            <span>重新检测</span>
          </button>
        </div>

        {!isDesktop ? (
          <div className="text-xs dsh-text-ter">
            当前运行在 {platformBridge.kind} 环境下，本机 Host 与 Pi 一键安装仅在桌面端（Tauri v2）可用；若需更新已连接远程宿主机的 Pi 内核，请前往「关于与更新」。
          </div>
        ) : (
          <RuntimeDependencies
            env={desktopEnv}
            busy={runtimeBusy}
            onRepair={() => void repairDesktopDependencies()}
            onCancel={desktopInstallCancel}
            progress={desktopInstallProgress || (desktopEnvLoading && !desktopEnv ? '正在检测本机环境…' : '')}
          />
        )}
      </div>

      {/* Local Host Card */}
      {isDesktop && (
        <div className="space-y-1.5">
          <div className="px-3 text-[12.5px] font-medium dsh-text-sec">本机 Host（pi-go-host）</div>
          <div className="dsh-glass-card rounded-[16px] p-3.5 space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold flex items-center gap-1.5 flex-wrap">
                  <span>Pi-Go Host</span>
                  <span
                    className="text-[10.5px] font-medium px-2 py-0.5 rounded-full"
                    style={{
                      background: desktopEnv?.hostRunning
                        ? 'color-mix(in srgb, var(--dsh-ok) 14%, transparent)'
                        : desktopEnv?.hostInstalled
                          ? 'color-mix(in srgb, var(--dsh-accent) 13%, transparent)'
                          : 'var(--dsh-pill-bg)',
                      color: desktopEnv?.hostRunning
                        ? 'var(--dsh-ok)'
                        : desktopEnv?.hostInstalled
                          ? 'var(--dsh-accent)'
                          : 'var(--dsh-text-tertiary)'
                    }}
                  >
                    {desktopEnv?.hostRunning
                      ? `运行中${desktopEnv.hostPid ? ` · PID ${desktopEnv.hostPid}` : ''}`
                      : desktopEnv?.hostInstalled
                        ? `已安装${desktopEnv.hostVersion ? ` v${desktopEnv.hostVersion}` : ''}`
                        : missingStatus}
                  </span>
                </div>
                <div className="text-[11.5px] dsh-text-ter mt-1 break-all font-mono">
                  {desktopEnv?.hostPath
                    ? `${desktopEnv.hostManaged ? '托管安装 · ' : '系统 PATH · '}${desktopEnv.hostPath}`
                    : '桌面端已内置 Host，安装后可直接连接本机。远程使用时可在高级选项中配置 Relay。'}
                </div>
                <HostBuildInfo installed={desktopEnv?.hostBuildId} bundled={desktopEnv?.bundledHostBuildId} />
              </div>
            </div>

            {desktopHostStartError && !desktopEnv?.hostRunning && (
              <p role="alert" className="flex items-start gap-1.5 text-xs leading-relaxed break-all select-text"
                style={{ color: 'var(--dsh-err)' }}>
                <WarningCircle size={15} className="shrink-0 mt-0.5" />
                <span>{desktopHostStartError}</span>
              </p>
            )}

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                disabled={runtimeBusy || desktopEnv?.hostRunning || (!automatic && (!desktopEnv?.nodeInstalled || nodeTooOld))}
                onClick={() => {
                  const source = hostFromRelay ? (hostDownloadRelay.trim() || relayUrl) : undefined;
                  if (hostFromRelay && !source) {
                    showToast('请先填写 Relay 地址');
                    return;
                  }
                  void installDesktopLocalHost({
                    relayUrl: source,
                    packageSpec: hostFromRelay ? undefined : desktopHostSpecDraft.trim() || undefined
                  });
                }}
                className="flex-1 min-w-[140px] h-9 rounded-xl text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 pressable disabled:opacity-50"
                style={{ background: 'var(--dsh-accent)' }}
              >
                <DownloadSimple size={14} className={installingHost ? 'animate-pulse' : ''} />
                <span>
                  {installingHost
                    ? '正在安装 Host…'
                    : hostFromRelay ? '从 Relay 安装 Host'
                      : desktopHostSpecDraft.trim() ? '安装自定义 Host'
                      : desktopEnv?.hostInstalled ? '重新安装内置 Host' : '安装内置 Host'}
                </span>
              </button>

              {desktopEnv?.hostInstalled && (
                <button
                  type="button"
                  aria-busy={switchingHost}
                  disabled={runtimeBusy || (!desktopEnv.hostRunning && (nodeTooOld || !desktopEnv.nodeInstalled))}
                  onClick={() => {
                    if (desktopEnv.hostRunning) {
                      void stopDesktopLocalHost();
                    } else {
                      const parsedPort = Number(desktopHostPortDraft.trim() || savedLocalPort);
                      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
                        showToast('监听端口必须是 1 到 65535 的整数');
                        return;
                      }
                      if (Boolean(desktopHostRelayDraft.trim()) !== Boolean(desktopHostSecretDraft.trim())) {
                        showToast('注册本机 Host 请同时填写 Relay 地址和 RELAY_SECRET。仅沿用已保存的配置时请将两项留空。');
                        return;
                      }
                      void startDesktopLocalHost({
                        relayUrl: desktopHostRelayDraft.trim() || undefined,
                        port: parsedPort,
                        relaySecret: desktopHostSecretDraft.trim() || undefined
                      });
                    }
                  }}
                  className="dsh-key-btn h-9 px-3.5 text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 disabled:opacity-50"
                  style={{
                    color: desktopEnv.hostRunning ? 'var(--dsh-err)' : 'var(--dsh-ok)',
                    background: desktopEnv.hostRunning
                      ? 'color-mix(in srgb, var(--dsh-err) 11%, transparent)'
                      : 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)'
                  }}
                >
                  {switchingHost ? (
                    <span aria-hidden="true" className="quiet-arc" style={{ width: 13, height: 13 }} />
                  ) : desktopEnv.hostRunning ? <Stop size={13} weight="fill" /> : <Play size={13} weight="fill" />}
                  <span>{desktopEnv.hostRunning ? '停止 Host' : '启动本机 Host'}</span>
                </button>
              )}
              {desktopEnv?.hostRunning && platformBridge.pairLocalHost && (
                <button
                  type="button"
                  disabled={runtimeBusy}
                  onClick={() => void connectLocalHost()}
                  className="flex-1 min-w-[120px] h-9 rounded-xl text-xs font-semibold pressable dsh-accent-btn disabled:opacity-50"
                >
                  {pairingLocal ? '正在连接…' : '直连本机'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Local Pi Kernel Card */}
      {isDesktop && (
        <div className="space-y-1.5">
          <div className="px-3 text-[12.5px] font-medium dsh-text-sec">本机 Pi 内核（pi-coding-agent）</div>
          <div className="dsh-glass-card rounded-[16px] p-3.5 space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold flex items-center gap-1.5 flex-wrap">
                  <span>Pi 内核</span>
                  <span
                    className="text-[10.5px] font-medium px-2 py-0.5 rounded-full"
                    style={{
                      background: desktopEnv?.piUpdateAvailable
                        ? 'color-mix(in srgb, var(--dsh-accent) 14%, transparent)'
                        : desktopEnv?.piInstalled
                          ? 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)'
                          : 'var(--dsh-pill-bg)',
                      color: desktopEnv?.piUpdateAvailable
                        ? 'var(--dsh-accent)'
                        : desktopEnv?.piInstalled
                          ? 'var(--dsh-ok)'
                          : 'var(--dsh-text-tertiary)'
                    }}
                  >
                    {desktopEnv?.piInstalled
                      ? desktopEnv.piUpdateAvailable && desktopEnv.piLatestVersion
                        ? `v${desktopEnv.piVersion || '?'} → 可更新至 v${desktopEnv.piLatestVersion}`
                        : desktopEnv.piLatestVersion
                          ? `v${desktopEnv.piVersion || '?'} · 已是最新`
                          : `已安装 v${desktopEnv.piVersion || '?'}`
                      : desktopEnv?.piPath ? '无法启动，请检查 Node.js 或重新安装' : missingStatus}
                  </span>
                </div>
                <div className="text-[11.5px] dsh-text-ter mt-1 break-all font-mono">
                  {desktopEnv?.piPath
                    ? `${desktopEnv.piManaged ? '托管目录 · ' : '系统 PATH · '}${desktopEnv.piPath}`
                    : '默认安装在当前用户的桌面托管目录。'}
                </div>
              </div>
              <button
                type="button"
                disabled={desktopEnvLoading || runtimeBusy}
                onClick={recheck}
                className="dsh-key-btn h-8 px-2.5 text-xs font-medium inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
              >
                <ArrowClockwise size={13} className={desktopEnvLoading ? 'animate-spin' : ''} />
                <span>检查</span>
              </button>
            </div>

            {desktopEnv && <LocalPiSource env={desktopEnv} />}
            {(installingPi || !desktopEnv?.piInstalled || desktopEnv.piUpdateAvailable) && (
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  disabled={runtimeBusy || !pi.valid || (!automatic && !desktopEnv?.npmInstalled)}
                  onClick={preferOffline ? installOffline : installPi}
                  className="flex-1 h-9 rounded-xl text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 pressable disabled:opacity-50"
                  style={{ background: 'var(--dsh-accent)' }}
                >
                  {desktopEnv?.piInstalled ? (
                    <ArrowCircleUp size={15} weight="fill" className={installingPi ? 'animate-pulse' : ''} />
                  ) : (
                    <DownloadSimple size={14} className={installingPi ? 'animate-pulse' : ''} />
                  )}
                  <span>
                    {installingPi ? '正在安装/更新 Pi 内核…'
                      : preferOffline ? `离线安装 Pi 内核 v${offlineVersion}`
                      : desktopPiGlobal ? '全局安装 Pi 内核'
                      : pi.spec !== pi.latest ? '按指定版本安装 Pi 内核'
                      : !desktopEnv?.piInstalled ? '一键安装 Pi 内核'
                      : desktopEnv.piLatestVersion ? `更新 Pi 内核至 v${desktopEnv.piLatestVersion}`
                      : '更新 Pi 内核'}
                  </span>
                </button>
              </div>
            )}

            {offlineVersion && !installingPi && (
              <p className="text-[11.5px] dsh-text-sec leading-relaxed">
                {preferOffline ? '已找到本地安装包。可在高级选项中通过 npm 安装指定版本。'
                  : `本地安装包 v${offlineVersion} 可用。点击「检查」可联网查询新版本。`}
              </p>
            )}

            {/* Advanced options toggle */}
            <button
              type="button"
              onClick={() => setDesktopAdvancedOpen((v) => !v)}
              className="text-[11.5px] dsh-text-ter hover:underline inline-flex items-center gap-1"
            >
              <CaretRight size={11} className={`dsh-chevron ${desktopAdvancedOpen ? 'rotate-90' : ''}`} />
              <span>高级安装与启动选项（内核包源 / 版本 / Relay 绑定）</span>
            </button>

            {desktopAdvancedOpen && (
              <div className="space-y-2.5 pt-1 text-xs">
                <div className="space-y-1">
                  <label className="dsh-text-sec font-medium">Pi 内核包与版本</label>
                  <div className="flex items-center gap-2">
                    <PiPackageField choice={pi} disabled={runtimeBusy} />
                    <button
                      type="button"
                      disabled={runtimeBusy || !pi.valid || (!automatic && !desktopEnv?.npmInstalled)}
                      onClick={installPi}
                      className="dsh-key-btn h-8 px-2.5 text-xs font-medium shrink-0 disabled:opacity-50"
                    >
                      {desktopPiGlobal ? '全局安装指定版本' : '安装指定版本'}
                    </button>
                  </div>
                </div>
                {offlineVersion && desktopEnv?.piInstalled && desktopEnv.piVersion &&
                  compareSemver(offlineVersion, desktopEnv.piVersion) >= 0 && (
                    <button
                      type="button" disabled={runtimeBusy} onClick={installOffline}
                      className="dsh-key-btn h-8 px-2.5 text-xs font-medium disabled:opacity-50"
                    >
                      离线安装 Pi 内核 v{offlineVersion}
                    </button>
                  )}
                <button
                  aria-pressed={desktopPiGlobal}
                  disabled={runtimeBusy}
                  type="button"
                  onClick={() => setDesktopPiGlobal((v) => !v)}
                  className="w-full flex items-center justify-between gap-2 py-1 text-left"
                >
                  <span className="dsh-text-sec">使用 npm 全局安装（-g，默认仅安装到托管目录）</span>
                  <ToggleSwitch on={desktopPiGlobal} />
                </button>
                {desktopPiGlobal && (
                  <p className="text-xs leading-relaxed dsh-text-sec">
                    全局安装会直接修改 npm 全局目录，无法取消或自动回退。
                    {desktopEnv?.piManaged && '桌面端仍会优先使用已有的托管版。'}
                  </p>
                )}
                <button aria-pressed={hostFromRelay} type="button" onClick={() => setHostFromRelay(v => !v)}
                  className="w-full flex items-center justify-between gap-2 py-1 text-left">
                  <span className="dsh-text-sec">从自托管 Relay 安装 Host（未发布时使用内置包）</span>
                  <ToggleSwitch on={hostFromRelay} />
                </button>
                {hostFromRelay && (
                  <label className="block space-y-1">
                    <span className="dsh-text-sec font-medium">Host 下载地址（仅用于安装）</span>
                    <input
                      type="url"
                      value={hostDownloadRelay}
                      onChange={(e) => setHostDownloadRelay(e.target.value)}
                      placeholder={relayUrl || 'https://pi.example.com'}
                      className="w-full rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
                      style={{ background: 'var(--dsh-pill-bg)' }}
                    />
                  </label>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <label className="dsh-text-sec font-medium">本机 Host 监听端口</label>
                    <input
                      type="text"
                      value={desktopHostPortDraft}
                      onChange={(e) => setDesktopHostPortDraft(e.target.value)}
                      placeholder={String(savedLocalPort)}
                      className="w-full rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
                      style={{ background: 'var(--dsh-pill-bg)' }}
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="dsh-text-sec font-medium">自定义 npm 包名（留空使用内置 Host）</label>
                    <input
                      type="text"
                      disabled={hostFromRelay}
                      value={desktopHostSpecDraft}
                      onChange={(e) => setDesktopHostSpecDraft(e.target.value)}
                      placeholder="可选，使用已配置的 npm 源"
                      className="w-full rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
                      style={{ background: 'var(--dsh-pill-bg)' }}
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <label className="dsh-text-sec font-medium">本机 Host 连接的 Relay 地址（可选）</label>
                    <input
                      type="text"
                      value={desktopHostRelayDraft}
                      onChange={(e) => setDesktopHostRelayDraft(e.target.value)}
                      placeholder="注册时填写 https://pi.example.com"
                      className="w-full rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
                      style={{ background: 'var(--dsh-pill-bg)' }}
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="dsh-text-sec font-medium">RELAY_SECRET（可选）</label>
                    <input
                      type="password"
                      value={desktopHostSecretDraft}
                      onChange={(e) => setDesktopHostSecretDraft(e.target.value)}
                      autoComplete="off"
                      placeholder="注册时填写，两项留空沿用原配置"
                      className="w-full rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
                      style={{ background: 'var(--dsh-pill-bg)' }}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Installation Log */}
      {desktopInstallLog && (
        <div className="dsh-glass-card rounded-[16px] p-3 space-y-1.5">
          <div className="flex items-center gap-1.5 text-[11.5px] font-medium dsh-text-sec">
            <TerminalWindow size={13} />
            <span>最近一次安装/更新输出</span>
          </div>
          <pre
            className="text-[11px] font-mono dsh-text-sec whitespace-pre-wrap break-all max-h-40 overflow-y-auto quiet-scroll rounded-xl p-2.5 select-text"
            style={{ background: 'var(--dsh-pill-bg)' }}
          >
            {desktopInstallLog}
          </pre>
        </div>
      )}
    </div>
  );
}
