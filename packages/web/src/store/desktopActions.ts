import { localHostPort, relayAddress } from '../lib/connectionAddress';
import type { DesktopInstallResult, LocalHostStatus, PlatformBridge } from '../lib/platform';
import type { PiGoTransport } from '../lib/transport';
import type { HostActionContext } from './actionContext';
import type { AppState } from './types';

type Actions = Pick<AppState, 'fetchDesktopEnvStatus' | 'installDesktopLocalHost' |
  'installOrUpdateDesktopPi' | 'startDesktopLocalHost' | 'stopDesktopLocalHost'>;

interface DesktopContext extends Pick<HostActionContext, 'get' | 'set'> {
  bridge: Pick<PlatformBridge, 'getDesktopEnvStatus' | 'installLocalHost' | 'installOrUpdateLocalPi' |
    'startLocalHost' | 'stopLocalHost'>;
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

  const fetchDesktopEnvStatus: Actions['fetchDesktopEnvStatus'] = async opts => {
    if (!bridge.getDesktopEnvStatus) return null;
    const seq = ++probeId;
    set({ desktopEnvLoading: true });
    try {
      const status = await bridge.getDesktopEnvStatus({
        checkLatest: Boolean(opts?.checkLatest),
        piPackage: opts?.piPackage
      });
      if (seq !== probeId) return null;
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

  const busy = () => get().desktopHostBusy || get().desktopPiBusy;

  // Both installers and the local Host operate on the same runtime directory.
  // Hold the UI lock through the follow-up probe, even if the page is remounted.
  async function run<T>(target: 'host' | 'pi', work: () => Promise<T>): Promise<T | null> {
    if (busy()) return null;
    ++probeId;
    set({ desktopEnvLoading: false, desktopHostBusy: target === 'host', desktopPiBusy: target === 'pi' });
    try {
      return await work();
    } finally {
      set({ desktopHostBusy: false, desktopPiBusy: false });
    }
  }

  function install(target: 'host' | 'pi', command: () => Promise<DesktopInstallResult>, piPackage?: string) {
    return run(target, async () => {
      const failure = target === 'host' ? '安装本机 Host 失败' : '安装/更新 Pi 内核失败';
      try {
        const result = await command();
        set({ desktopInstallLog: result.output || result.error || '' });
        if (result.ok) {
          const message = target === 'host' ? '本机 Host 安装成功' : 'Pi 内核已就绪';
          get().showToast(message + (result.version ? ` (v${result.version})` : ''));
          await fetchDesktopEnvStatus({ checkLatest: target === 'pi', piPackage, silent: true });
        } else {
          get().showToast(result.error || failure);
        }
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        set({ desktopInstallLog: message });
        get().showToast(`${failure}：${message}`);
        return null;
      }
    });
  }

  function recordHostStatus(status: LocalHostStatus) {
    // Keep the start/stop response usable if the more expensive probe fails.
    const env = get().desktopEnv;
    if (env) set({ desktopEnv: {
      ...env, hostRunning: status.running, hostPid: status.pid, hostDirectUrl: status.directUrl
    } });
  }

  return {
    fetchDesktopEnvStatus: opts => busy() ? Promise.resolve(null) : fetchDesktopEnvStatus(opts),

    installDesktopLocalHost: async opts => {
      const installHost = bridge.installLocalHost;
      if (!installHost) {
        get().showToast('仅桌面端支持安装本机 Host');
        return null;
      }
      return install('host', () => installHost({
        relayUrl: optionalRelay(opts?.relayUrl), packageSpec: opts?.packageSpec?.trim() || undefined
      }));
    },

    installOrUpdateDesktopPi: async opts => {
      const installPi = bridge.installOrUpdateLocalPi;
      if (!installPi) {
        get().showToast('仅桌面端支持安装本机 Pi 内核');
        return null;
      }
      const packageSpec = opts?.packageSpec?.trim() || undefined;
      return install('pi', () => installPi({ packageSpec, globalInstall: Boolean(opts?.globalInstall) }), packageSpec);
    },

    startDesktopLocalHost: async opts => {
      const startHost = bridge.startLocalHost;
      if (!startHost) {
        get().showToast('仅桌面端支持启动本机 Host');
        return;
      }
      await run('host', async () => {
        const originalHost = get().activeHostId;
        try {
          const relay = optionalRelay(opts?.relayUrl);
          if (opts?.relaySecret && !relay) throw new Error('请同时填写本机 Host 连接的 Relay 地址');
          const status = await startHost(relay, opts?.port, { relaySecret: opts?.relaySecret, hostName: opts?.hostName });
          recordHostStatus(status);
          get().showToast(status.running ? `本机 Host 已启动 (${status.directUrl || '7788'})` : '本机 Host 未能启动');
          const current = get();
          const active = current.hosts.find(h => h.id === current.activeHostId);
          const port = localHostPort(active?.relayUrl || '');
          if (active && active.id === originalHost && port && status.running && status.directUrl === `http://127.0.0.1:${port}` &&
              transport.state === 'disconnected' && (!transport.activeRelayUrl || transport.activeRelayUrl === active.relayUrl)) {
            await current.connectSavedHost(active.id);
          }
          await fetchDesktopEnvStatus({ silent: true });
        } catch (err) {
          get().showToast(`启动本机 Host 失败：${err instanceof Error ? err.message : String(err)}`);
        }
      });
    },

    stopDesktopLocalHost: async () => {
      const stopHost = bridge.stopLocalHost;
      if (!stopHost) return;
      await run('host', async () => {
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
          await fetchDesktopEnvStatus({ silent: true });
        } catch (err) {
          get().showToast(`停止本机 Host 失败：${err instanceof Error ? err.message : String(err)}`);
        }
      });
    }
  };
}
