import { normalizeShortCode } from '@pi-go/protocol';
import { isLocalHostRoute, relayAddress } from '../lib/connectionAddress';
import type { PlatformBridge } from '../lib/platform';
import type { PiGoTransport, TransportCallbacks } from '../lib/transport';
import type { HostActionContext } from './actionContext';
import { updatePresence } from './hostPresence';
import { idleHostRequests } from './hostState';
import { loadSavedHosts, savePairedHost } from './preferences';
import type { AppState } from './types';

type Store = Pick<HostActionContext, 'get' | 'set'>;
type Actions = Pick<AppState, 'connectSavedHost' | 'pairHostWithShortCode'>;
type Pairing = Parameters<Actions['pairHostWithShortCode']>[0];
type ConnectionTransport = Pick<PiGoTransport, 'connectTrustedViaRelay' | 'pairViaShortCode' | 'disconnect' |
  'isConnected' | 'targetHostId' | 'activeRelayUrl'>;
type Bridge = Pick<PlatformBridge, 'getOrCreateIdentity' | 'deviceName' | 'kind'>;

interface Attempt {
  id: number;
  relay: string;
  target: string | null;
  pair?: { params: Pairing; finish: (message?: string) => void };
}

/** A single connection attempt can own multiple reconnects. Each channel
 * gets a separate hydration lifetime, while obsolete callbacks stay inert. */
export function createConnections(transport: ConnectionTransport, bridge: Bridge, cancelHydration: () => void) {
  let attemptId = 0;
  let pairRequest = 0;
  let releasePair: (() => void) | undefined;

  function advance() {
    releasePair?.();
    releasePair = undefined;
    cancelHydration();
    return ++attemptId;
  }

  function callbacks(store: Store, attempt: Attempt): TransportCallbacks {
    const { get, set } = store;
    const current = () => attempt.id === attemptId;
    const route = () => (transport.activeRelayUrl || attempt.relay).trim().replace(/\/+$/, '');
    const disconnected = (message: string) => {
      cancelHydration();
      set(state => ({
        ...idleHostRequests(),
        connectedHostId: state.connectedHostId === attempt.target ? null : state.connectedHostId,
        pendingUiRequests: [],
        hosts: state.hosts.map(host => host.id === attempt.target
          ? { ...host, status: 'offline', shortStatus: message || '连接已断开' } : host)
      }));
    };

    return {
      onSasReady: (sas, hostId) => {
        if (current()) attempt.pair?.params.onSasReady?.(sas, hostId);
      },
      onPresence: (ids, discovered) => {
        if (current()) updatePresence(store, {
          relay: route(), targetId: attempt.target, online: new Set(ids), discovered
        });
      },
      onHostPresence: (id, online, host) => {
        if (current()) updatePresence(store, {
          relay: route(), targetId: attempt.target, changedId: id,
          online: new Set(online ? [id] : []), discovered: online && host ? [host] : undefined
        });
      },
      onRelayUpdate: event => {
        if (current()) get().handleRelayUpdateSignal(event);
      },
      onConnected: (hostId, hostSignPub) => {
        if (!current()) return;
        if (attempt.pair && !attempt.target) {
          attempt.target = hostId;
          releasePair?.();
          releasePair = undefined;
          // Persist a trusted binding even if one of the initial reads fails.
          const name = loadSavedHosts().find(h => h.hostId === hostId)?.hostName ?? hostId;
          if (!hostSignPub || !savePairedHost({ hostId, hostName: name, hostSignPub, relayUrl: attempt.relay })) {
            get().showToast('设备已连接，但本地绑定保存失败，请检查浏览器存储');
          }
          attempt.pair.params.onPaired?.(hostId);
          attempt.pair = undefined;
        }
        if (current()) void get().hydrateFromLiveHost(hostId, { attemptId: attempt.id, relayUrl: attempt.relay });
      },
      onEvent: message => {
        if (current()) get().handleLiveHostEvent(message);
      },
      onDisconnected: (reason, intentional) => {
        if (!current()) return;
        if (!attempt.target) attempt.pair?.finish(intentional ? undefined : reason || '配对连接已断开');
        else {
          disconnected(reason);
          if (!intentional && isLocalHostRoute(attempt.relay)) void get().checkDesktopHostExit(current);
        }
      },
      onError: message => {
        if (!current()) return;
        if (!attempt.target) {
          attempt.pair?.finish(message || '连接中继失败，请检查网络后重试');
          return;
        }
        // Nonfatal Relay notices do not close the authenticated channel.
        if (!transport.isConnected || transport.targetHostId !== attempt.target) disconnected(message);
        get().showToast(message);
      }
    };
  }

  function actions(store: Store): Actions {
    const { get, set } = store;
    return {
      connectSavedHost: async (hostId, newRelayUrl) => {
        const saved = loadSavedHosts();
        const target = saved.find(h => h.hostId === hostId);
        if (!target) return;
        const id = advance();
        const relay = newRelayUrl || target.relayUrl || get().relayUrl;
        const handlers = callbacks(store, { id, relay, target: hostId });
        set(state => ({
          ...idleHostRequests(),
          connectedHostId: null,
          pendingUiRequests: [],
          hosts: state.hosts.map(host => host.id === hostId
            ? { ...host, status: 'connecting', shortStatus: isLocalHostRoute(relay) ? '正在直连本机…' : '正在通过 Relay 重连…' }
            : host)
        }));
        try {
          const identity = await bridge.getOrCreateIdentity();
          if (id !== attemptId) return;
          await transport.connectTrustedViaRelay({
            relayUrl: relay, hostId, expectedHostSignPub: target.hostSignPub, identity,
            watchedHostIds: saved.filter(h => h.hostId === hostId || h.relayUrl === relay).map(h => h.hostId),
            callbacks: handlers
          });
        } catch (error) {
          if (id !== attemptId) return;
          transport.disconnect('连接失败', { notify: false });
          handlers.onError?.(error instanceof Error ? error.message : '连接失败，请重试');
        }
      },

      pairHostWithShortCode: async params => {
        const relay = isLocalHostRoute(params.relayUrl) ? params.relayUrl : relayAddress(params.relayUrl);
        if (!relay) throw new Error('请输入有效的 Relay 地址，例如 https://pi.example.com');
        try {
          normalizeShortCode(params.code);
        } catch {
          throw new Error('请输入有效的 8 位配对码');
        }
        if (params.signal?.aborted) return;
        const previous = attemptId;
        const ticket = ++pairRequest;
        const identity = await bridge.getOrCreateIdentity();
        if (ticket !== pairRequest || previous !== attemptId || params.signal?.aborted) return;

        const previousHostId = get().connectedHostId;
        const saved = loadSavedHosts();
        const id = advance();
        set({ ...idleHostRequests(), connectedHostId: null, pendingUiRequests: [] });
        const finish = (message?: string) => {
          if (id !== attemptId) return;
          advance();
          transport.disconnect('配对已结束', { notify: false });
          if (previousHostId && get().activeHostId === previousHostId && saved.some(h => h.hostId === previousHostId)) {
            void get().connectSavedHost(previousHostId);
          }
          if (message) params.onError?.(message);
        };
        const cancel = () => finish();
        releasePair = () => params.signal?.removeEventListener('abort', cancel);
        params.signal?.addEventListener('abort', cancel, { once: true });
        const attempt: Attempt = { id, relay, target: null, pair: { params, finish } };
        try {
          await transport.pairViaShortCode({
            relayUrl: relay, code: params.code, expectedHostSignPub: params.expectedHostSignPub,
            identity, deviceName: bridge.deviceName, platform: bridge.kind,
            watchedHostIds: saved.filter(h => h.relayUrl === relay).map(h => h.hostId),
            callbacks: callbacks(store, attempt)
          });
        } catch (error) {
          if (!attempt.target) finish(error instanceof Error ? error.message : '连接失败，请重试');
        }
      }
    };
  }

  return { actions, get attemptId() { return attemptId; } };
}
