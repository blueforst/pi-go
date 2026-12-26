import type { DiscoveredRelayHost } from '@pi-go/protocol';
import { idleHostRequests } from './hostState';
import { savePairedHost } from './preferences';
import type { HostActionContext } from './actionContext';
import type { HostItem } from './types';

function applyDiscoveredHosts(
  curHosts: HostItem[],
  relayUrl: string,
  discovered: DiscoveredRelayHost[] | undefined,
  opts?: { activeTargetHostId?: string | null; connectedHostId?: string | null }
): { hosts: HostItem[]; newlyDiscovered: DiscoveredRelayHost[] } {
  if (!discovered || discovered.length === 0) {
    return { hosts: curHosts, newlyDiscovered: [] };
  }
  const cleanRelay = relayUrl.trim().replace(/\/+$/, '');
  const byId = new Map(curHosts.map((h) => [h.id, h]));
  const nextHosts = [...curHosts];
  const newlyDiscovered: DiscoveredRelayHost[] = [];

  for (const d of discovered) {
    if (!d?.hostId || !d?.hostSignPub) continue;
    const existing = byId.get(d.hostId);
    if (!existing) {
      const item: HostItem = {
        id: d.hostId,
        name: d.hostName || d.hostId,
        hostSignPub: d.hostSignPub,
        relayUrl: cleanRelay,
        status: 'online',
        shortStatus: '同 Relay 自动发现 · 在线',
        detail: `${d.platform ? `${d.platform} · ` : ''}同 Relay 自动发现`,
        workspaces: [],
        chats: []
      };
      const saved = savePairedHost({
        hostId: d.hostId,
        hostName: item.name,
        hostSignPub: d.hostSignPub,
        relayUrl: cleanRelay
      }, true);
      if (!saved) continue;
      nextHosts.push(item);
      byId.set(d.hostId, item);
      newlyDiscovered.push(d);
    } else {
      if ((existing.relayUrl && existing.relayUrl !== cleanRelay) ||
          (existing.hostSignPub && existing.hostSignPub !== d.hostSignPub)) continue;
      const idx = nextHosts.findIndex((h) => h.id === d.hostId);
      if (idx >= 0) {
        const isConnectingTarget =
          opts?.activeTargetHostId === d.hostId && opts?.connectedHostId !== d.hostId;
        nextHosts[idx] = {
          ...existing,
          name: d.hostName || existing.name,
          hostSignPub: d.hostSignPub || existing.hostSignPub,
          relayUrl: existing.relayUrl || cleanRelay,
          status: isConnectingTarget ? 'connecting' : 'online',
          shortStatus: isConnectingTarget
            ? '在线 · 握手中…'
            : existing.id === opts?.connectedHostId
              ? existing.shortStatus
              : '在线'
        };
      }
    }
  }
  return { hosts: nextHosts, newlyDiscovered };
}

interface Presence {
  relay: string;
  targetId: string | null;
  changedId?: string;
  online: ReadonlySet<string>;
  discovered?: DiscoveredRelayHost[];
}

/** A snapshot refreshes all hosts on one Relay. A delta touches exactly one.
 * Never replace another route's host or downgrade a verified channel to handshaking. */
export function updatePresence({ get, set }: Pick<HostActionContext, 'get' | 'set'>, presence: Presence) {
  const { relay, targetId, changedId, online, discovered } = presence;
  const state = get();
  const mapped = state.hosts.map((host): HostItem => {
    if (changedId && host.id !== changedId) return host;
    if (host.relayUrl && host.relayUrl !== relay && host.id !== targetId) return host;
    if (!online.has(host.id)) {
      return { ...host, status: 'offline', shortStatus: changedId ? '已离线' : '宿主机当前离线' };
    }
    if (host.id === state.connectedHostId) return host;
    return host.id === targetId
      ? { ...host, status: 'connecting', shortStatus: '在线 · 握手中…' }
      : { ...host, status: 'online', shortStatus: '在线' };
  });
  const next = applyDiscoveredHosts(mapped, relay, discovered, {
    activeTargetHostId: targetId, connectedHostId: state.connectedHostId
  });
  const dropped = changedId && changedId === state.connectedHostId && changedId === targetId && !online.has(changedId);
  set({
    hosts: next.hosts,
    ...(dropped ? { ...idleHostRequests(), connectedHostId: null, pendingUiRequests: [] } : {})
  });
  const added = next.newlyDiscovered.filter(d => d.hostId !== targetId);
  if (added.length === 1) get().showToast(`已自动发现同 Relay 主机「${added[0]!.hostName}」`);
  else if (added.length > 1) get().showToast(`已自动发现 ${added.length} 台同 Relay 主机`);
}
