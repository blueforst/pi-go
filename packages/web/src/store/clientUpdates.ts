import type { StoreApi } from 'zustand';
import { relayAddress } from '../lib/connectionAddress';
import type { PlatformBridge } from '../lib/platform';
import {
  applyReadyClientUpdate, clientUpdateError, createInitialClientUpdateStatus, runClientUpdateCheck
} from '../lib/updater';
import type { AppState } from './types';

type Actions = Pick<AppState, 'checkClientUpdate' | 'applyClientUpdate'>;
type Store = Pick<StoreApi<AppState>, 'getState' | 'setState' | 'subscribe'>;

function hostRoute(state: AppState) {
  return state.hosts.find(host => host.id === state.activeHostId)?.relayUrl || '';
}

function updateSource(state: AppState, bridge: PlatformBridge) {
  // A browser reload always fetches the page from its own deployment.
  if (bridge.kind === 'web') return '';
  return relayAddress(hostRoute(state)) || relayAddress(state.relayUrl);
}

export function createClientUpdates(store: Store, bridge: PlatformBridge): Actions {
  const { getState: get, setState: set } = store;
  let current: { source: string; controller: AbortController } | undefined;

  function discard() {
    const stale = current;
    current = undefined;
    stale?.controller.abort();
    set({ clientUpdate: createInitialClientUpdateStatus(bridge.kind) });
  }

  // Invalidate at the transition itself, even on a quick A -> B -> A switch.
  // Avoid URL parsing on streaming updates, which also replace the hosts array.
  store.subscribe((state, previous) => {
    if (!current || state.clientUpdate.phase === 'installing') return;
    if (state.relayUrl === previous.relayUrl && state.activeHostId === previous.activeHostId &&
        (state.hosts === previous.hosts || hostRoute(state) === hostRoute(previous))) return;
    if (current.source !== updateSource(state, bridge)) discard();
  });

  const checkClientUpdate: Actions['checkClientUpdate'] = async opts => {
    const { phase } = get().clientUpdate;
    if (phase === 'checking' || phase === 'downloading' || phase === 'installing') return;
    const source = updateSource(get(), bridge);
    if (!source && bridge.kind !== 'web') {
      if (!opts?.silent) get().showToast('请先配置自托管 Relay 地址');
      return;
    }
    const request = { source, controller: new AbortController() };
    current = request;
    const res = await runClientUpdateCheck({
      relayUrl: source, bridge, signal: request.controller.signal,
      onStatus: patch => {
        if (request === current) set(s => ({ clientUpdate: { ...s.clientUpdate, ...patch } }));
      }
    });
    if (opts?.silent || request !== current) return;
    if (res.phase === 'ready') {
      get().showToast(`发现新版本 v${res.availableVersion}，点击更新图标即可生效`);
    } else if (res.phase === 'native_required') {
      get().showToast(`发现新版本 v${res.availableVersion}（需升级原生安装包）`);
    } else if (res.phase === 'error') {
      get().showToast(res.lastError || clientUpdateError(res.failureStage));
    } else {
      get().showToast(`当前已是最新版本 v${res.currentVersion}`);
    }
  };

  const applyClientUpdate: Actions['applyClientUpdate'] = async () => {
    const status = get().clientUpdate;
    if (status.phase === 'installing') return;
    const request = current;
    if (!request || request.source !== updateSource(get(), bridge)) {
      if (request) discard();
      return checkClientUpdate();
    }
    if (status.phase === 'native_required') {
      if (status.downloadUrl && typeof window !== 'undefined') window.open(status.downloadUrl, '_blank', 'noopener');
      else get().openSettings('about');
      return;
    }
    if (status.phase !== 'ready') return checkClientUpdate();
    try {
      await applyReadyClientUpdate({
        status, bridge,
        onStatus: patch => {
          if (request === current) set(s => ({ clientUpdate: { ...s.clientUpdate, ...patch } }));
        }
      });
    } catch (err) {
      if (request !== current) return;
      if (request.source !== updateSource(get(), bridge)) discard();
      get().showToast(`安装更新失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };
  return { checkClientUpdate, applyClientUpdate };
}
