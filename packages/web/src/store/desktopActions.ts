import { localHostPort, relayAddress } from '../lib/connectionAddress';
import { desktopSearchPort } from '../lib/localSearch';
import { compareSemver, type DesktopEnvStatus, type InstallProgress } from '@pi-go/protocol';
import type { DesktopInstallResult, LocalHostStatus, PlatformBridge } from '../lib/platform';
import type { PiGoTransport } from '../lib/transport';
import type { HostActionContext } from './actionContext';
import type { AppState } from './types';

type Actions = Pick<AppState, 'fetchDesktopEnvStatus' | 'repairDesktopDependencies' | 'installDesktopLocalHost' |
  'installOrUpdateDesktopPi' | 'startDesktopLocalHost' | 'stopDesktopLocalHost' | 'checkDesktopHostExit'>;

type RuntimeTask = NonNullable<AppState['desktopRuntimeTask']>;
const installMessages = {
  host: { success: '本机 Host 安装成功', failure: '安装本机 Host 失败' },
  pi: { success: 'Pi 内核已就绪', failure: '安装/更新 Pi 内核失败' },
  dependencies: { success: '本机依赖已就绪', failure: '补齐本机依赖失败' },
  search: { success: '本机搜索工具已就绪', failure: '配置本机搜索工具失败' }
};

interface DesktopContext extends Pick<HostActionContext, 'get' | 'set'> {
  bridge: Pick<PlatformBridge, 'getDesktopEnvStatus' | 'getDesktopPiLatestVersion' | 'installLocalHost' | 'installOrUpdateLocalPi' |
    'repairLocalDependencies' | 'startLocalHost' | 'stopLocalHost' | 'localHostStatus'>;
  transport: Pick<PiGoTransport, 'activeRelayUrl' | 'state' | 'disconnect'>;
}

function optionalRelay(raw?: string) {
  if (!raw?.trim()) return undefined;
  const url = relayAddress(raw);
  if (!url) throw new Error('请输入有效的 Relay 地址');
  return url;
}

export function createDesktopActions({ get, set, bridge, transport }: DesktopContext): Actions {
  let probeId = 0;
  let localProbe: { piPackage?: string; result: Promise<DesktopEnvStatus> } | undefined;

  const fetchDesktopEnvStatus: Actions['fetchDesktopEnvStatus'] = async opts => {
    const inspect = bridge.getDesktopEnvStatus;
    if (!inspect) return null;
    const checkVersion = bridge.getDesktopPiLatestVersion;
    const piPackage = opts?.piPackage;
    const seq = ++probeId;
    set({ desktopEnvLoading: true });
    try {
      // Opening settings during startup can share the local probe. Manual
      // refreshes and older shells still run their own native check.
      const reuse = checkVersion && opts?.silent && localProbe && localProbe.piPackage === piPackage;
      const result = reuse && localProbe ? localProbe.result
        : inspect({ checkLatest: Boolean(opts?.checkLatest && !checkVersion), piPackage });
      if (checkVersion) localProbe = { piPackage, result };
      let status: DesktopEnvStatus;
      try {
        status = await result;
      } finally {
        if (localProbe?.result === result) localProbe = undefined;
      }
      if (seq !== probeId) return null;
      if (opts?.checkLatest && checkVersion && status.npmInstalled && (!opts.silent || (status.piInstalled && !status.offlinePiVersion))) {
        // A slow or unreachable registry must not hide local controls. A
        // later start/stop/install supersedes both halves of this request.
        set({ desktopEnv: status });
        const latest = await checkVersion(status.piPackage).catch(() => null);
        if (seq !== probeId) return null;
        if (latest) status = {
          ...status, piLatestVersion: latest,
          piUpdateAvailable: !status.piVersion || compareSemver(latest, status.piVersion) > 0
        };
      }
      set({ desktopEnv: status, desktopEnvLoading: false });
      if (!opts?.silent && opts?.checkLatest) {
        if (status.piUpdateAvailable && status.piLatestVersion) {
          get().showToast(`发现 Pi 内核新版本 v${status.piLatestVersion}`);
        } else if (status.piInstalled && status.piLatestVersion && status.piVersion) {
          get().showToast(`本机 Pi 内核已是最新 (v${status.piVersion})`);
        } else if (status.piInstalled) {
          get().showToast('已找到本机 Pi，但无法确认最新版本');
        }
      }
      return status;
    } catch (err) {
      if (seq !== probeId) return null;
      set({ desktopEnvLoading: false });
      if (!opts?.silent) {
        get().showToast(`检测本机环境失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return null;
    }
  };

  const busy = () => Boolean(get().desktopRuntimeTask);

  // Installs and Host startup operate on the same runtime directory. Hold
  // the UI lock through installation verification even across remounts.
  async function run<T>(target: RuntimeTask, work: () => Promise<T>): Promise<T | null> {
    if (busy()) return null;
    ++probeId;
    localProbe = undefined;
    set({ desktopEnvLoading: false, desktopRuntimeTask: target });
    try {
      return await work();
    } finally {
      set({ desktopRuntimeTask: null });
    }
  }

  function install(target: keyof typeof installMessages, command: (progress?: InstallProgress) => Promise<DesktopInstallResult>) {
    return run(target, async () => {
      const { failure, success } = installMessages[target];
      const showFailure = (message?: string) => {
        const text = message?.trim() || failure;
        get().showToast(text.length > 90 || text.includes('\n') ? `${failure}，请查看安装输出` : text);
      };
      const automatic = get().desktopEnv?.dependenciesReady !== undefined;
      let acceptingProgress = true;
      let cancelling = false;
      const progress: InstallProgress = (message, cancel) => {
        if (!acceptingProgress || cancelling) return;
        const requestCancel = async () => {
          if (!acceptingProgress || cancelling || !cancel) return;
          cancelling = true;
          set({ desktopInstallProgress: '正在取消安装…', desktopInstallCancel: null });
          // Keep the install lock until the original command has cleaned up.
          const accepted = await cancel().catch(() => false);
          if (!accepted && acceptingProgress) {
            cancelling = false;
            progress(message, cancel);
            get().showToast('未能取消安装，请重试');
          }
        };
        set({
          desktopInstallProgress: message,
          desktopInstallCancel: cancel && get().desktopEnv?.canCancelInstall ? requestCancel : null
        });
      };
      set({ desktopInstallProgress: '正在准备安装…', desktopInstallLog: '' });
      try {
        const result = await command(automatic ? progress : undefined);
        acceptingProgress = false;
        set({
          desktopInstallCancel: null, desktopInstallLog: result.output || result.error || '',
          ...(target === 'host' && result.ok && { desktopHostStartError: '' })
        });
        if (result.ok) {
          const warning = result.warning?.trim();
          const message = result.source === 'npm-global' ? 'Pi 内核已全局安装' : success;
          if (warning) {
            get().showToast(warning.length > 90 || warning.includes('\n') ? '安装已完成，请查看安装输出中的提示' : warning);
          } else {
            get().showToast(message + (result.version ? ` (v${result.version})` : ''));
          }
        } else {
          showFailure(result.error);
        }
        // Dependency setup may succeed even if the subsequent npm install fails.
        if (result.ok || automatic) {
          set({ desktopInstallProgress: '正在核对本机环境…' });
          await fetchDesktopEnvStatus({ silent: true });
        }
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        set({ desktopInstallLog: message });
        showFailure(`${failure}：${message}`);
        return null;
      } finally {
        acceptingProgress = false;
        set({ desktopInstallProgress: '', desktopInstallCancel: null });
      }
    });
  }

  function recordHostStatus(status: LocalHostStatus) {
    // Starting and stopping change process state only. The native result
    // already includes it, so preserve dependency and registry information.
    const env = get().desktopEnv;
    if (!env) {
      // A cold start from the welcome screen has no cached tool versions.
      // Read them in parallel with the already-ready trusted connection.
      void fetchDesktopEnvStatus({ silent: true });
      return;
    }
    set({ desktopEnv: {
      ...env, hostRunning: status.running, hostPid: status.pid, hostDirectUrl: status.directUrl
    } });
  }

  return {
    fetchDesktopEnvStatus: opts => busy() ? Promise.resolve(null) : fetchDesktopEnvStatus(opts),

    repairDesktopDependencies: async mode => {
      const repair = bridge.repairLocalDependencies;
      if (!repair || !get().desktopEnv?.canRepairDependencies) return null;
      if (mode === 'search') {
        const port = desktopSearchPort(get().desktopEnv, transport.activeRelayUrl);
        if (!port || !get().connectedHostId || get().connectedHostId !== get().activeHostId) return null;
        const offline = !!get().piSettings?.effective.offline;
        return install('search', progress => repair(progress, { port, offline }));
      }
      return install('dependencies', repair);
    },

    installDesktopLocalHost: async opts => {
      const installHost = bridge.installLocalHost;
      if (!installHost) {
        get().showToast('仅桌面端支持安装本机 Host');
        return null;
      }
      return install('host', progress => installHost({
        relayUrl: optionalRelay(opts?.relayUrl), packageSpec: opts?.packageSpec?.trim() || undefined
      }, progress));
    },

    installOrUpdateDesktopPi: async opts => {
      const installPi = bridge.installOrUpdateLocalPi;
      if (!installPi) {
        get().showToast('仅桌面端支持安装本机 Pi 内核');
        return null;
      }
      const packageSpec = opts?.packageSpec?.trim() || undefined;
      return install('pi', progress => installPi({
        packageSpec, globalInstall: Boolean(opts?.globalInstall), ...(opts?.offline ? { offline: true } : {})
      }, progress));
    },

    startDesktopLocalHost: async opts => {
      const startHost = bridge.startLocalHost;
      if (!startHost) {
        get().showToast('仅桌面端支持启动本机 Host');
        return;
      }
      await run('start', async () => {
        const originalHost = get().activeHostId;
        set({ desktopHostStartError: '' });
        let status: LocalHostStatus;
        try {
          const relay = optionalRelay(opts?.relayUrl);
          if (opts?.relaySecret && !relay) throw new Error('请同时填写本机 Host 连接的 Relay 地址');
          status = await startHost(relay, opts?.port, { relaySecret: opts?.relaySecret, hostName: opts?.hostName });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          set({ desktopHostStartError: message });
          get().showToast(`启动本机 Host 失败：${message}`);
          return;
        }
        recordHostStatus(status);
        if (!status.running) {
          set({ desktopHostStartError: '本机 Host 未能启动' });
          get().showToast('本机 Host 未能启动');
          return;
        }
        get().showToast(`本机 Host 已启动 (${status.directUrl || '7788'})`);
        const current = get();
        const active = current.hosts.find(h => h.id === current.activeHostId);
        const port = localHostPort(active?.relayUrl || '');
        if (active && active.id === originalHost && port && status.directUrl === `http://127.0.0.1:${port}` &&
            transport.state === 'disconnected' && (!transport.activeRelayUrl || transport.activeRelayUrl === active.relayUrl)) {
          try {
            await current.connectSavedHost(active.id);
          } catch {
            get().showToast('本机 Host 已启动，自动重连失败，请手动重连');
          }
        }
      });
    },

    checkDesktopHostExit: async isCurrent => {
      const route = transport.activeRelayUrl;
      const inspect = bridge.localHostStatus;
      if (!inspect || !localHostPort(route) || busy()) return;
      const seq = probeId;
      const status = await inspect().catch(() => null);
      // Leave retries alone on a transient socket failure. A new launch,
      // manual reconnect or Host switch also supersedes this observation.
      if (status?.running !== false || seq !== probeId || !isCurrent() ||
          transport.state !== 'disconnected' || transport.activeRelayUrl !== route) return;
      const reason = '本机 Host 已停止';
      transport.disconnect(reason, { notify: false });
      ++probeId;
      localProbe = undefined;
      set(s => ({
        desktopEnvLoading: false,
        desktopEnv: s.desktopEnv && { ...s.desktopEnv, hostRunning: false, hostPid: undefined, hostDirectUrl: undefined },
        hosts: s.hosts.map(h => h.id === s.activeHostId && h.relayUrl === route
          ? { ...h, status: 'offline' as const, shortStatus: reason } : h)
      }));
    },

    stopDesktopLocalHost: async () => {
      const stopHost = bridge.stopLocalHost;
      if (!stopHost) return;
      await run('stop', async () => {
        try {
          const route = transport.activeRelayUrl;
          const port = localHostPort(route);
          const managedUrl = get().desktopEnv?.hostDirectUrl;
          const status = await stopHost();
          recordHostStatus(status);
          if (!status.running && port && (!managedUrl || managedUrl === `http://127.0.0.1:${port}`) &&
              transport.activeRelayUrl === route) {
            transport.disconnect('本机 Host 已停止');
          }
          get().showToast(status.running ? '本机 Host 未能停止' : '已停止本机 Host');
        } catch (err) {
          get().showToast(`停止本机 Host 失败：${err instanceof Error ? err.message : String(err)}`);
        }
      });
    }
  };
}
