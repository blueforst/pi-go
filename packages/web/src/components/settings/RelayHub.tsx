import { useEffect, useRef, useState } from 'react';
import { WarningCircle } from '@phosphor-icons/react';
import type { RelayHostUpdateMode, RelayHubSnapshot, RelayRolloutStrategy } from '@pi-go/protocol';
import { useAppStore } from '../../store/useAppStore';

// This component is mounted only while the administrator has the drawer
// open. Its key is the saved endpoint, so a change never reuses the secret.
export function RelayHub({ base }: { base: string }) {
  const showToast = useAppStore(s => s.showToast);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const [hubSecret, setHubSecret] = useState('');
  const [hubSnap, setHubSnap] = useState<RelayHubSnapshot | null>(null);
  const [hubBusy, setHubBusy] = useState(false);
  const [hubError, setHubError] = useState<string | null>(null);

  const callRelayHub = async (
    apiPath: string,
    init?: { method?: string; body?: unknown },
    toastMsg?: string
  ): Promise<void> => {
    const sec = hubSecret.trim();
    if (!base) {
      setHubError('未配置 Relay 地址');
      return;
    }
    if (!sec) {
      setHubError('请输入 RELAY_SECRET');
      return;
    }
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    setHubBusy(true);
    setHubError(null);
    try {
      const res = await fetch(`${base}${apiPath}`, {
        method: init?.method ?? 'GET',
        signal: controller.signal,
        redirect: 'error',
        headers: {
          'x-relay-secret': sec,
          ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {})
        },
        ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {})
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        snapshot?: RelayHubSnapshot;
        relayTime?: string;
      };
      if (controller.signal.aborted) throw new Error('连接超时');
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      if (data.snapshot) {
        setHubSnap(data.snapshot);
      } else if (data.relayTime) {
        setHubSnap(data as unknown as RelayHubSnapshot);
      }
      if (toastMsg) showToast(toastMsg);
    } catch (err) {
      setHubError(controller.signal.aborted ? '连接超时，请检查 Relay 地址' : err instanceof Error ? err.message : String(err));
    } finally {
      window.clearTimeout(timeout);
      request.current = null;
      setHubBusy(false);
    }
  };

  return (
    <div className="p-4 dsh-hair-t space-y-2.5">
      <div className="flex items-center gap-2">
        <input
          type="password" aria-label="Relay 管理密钥" autoComplete="off" disabled={hubBusy}
          value={hubSecret}
          onChange={e => { setHubSecret(e.target.value); setHubSnap(null); setHubError(null); }}
          placeholder="输入 RELAY_SECRET 解锁中枢管理"
          className="flex-1 min-w-0 rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
          style={{ background: 'var(--dsh-pill-bg)' }}
        />
        <button
          type="button"
          disabled={hubBusy || !base || !hubSecret.trim()}
          onClick={() => void callRelayHub('/api/hub/status')}
          className="h-8 px-3 rounded-xl text-xs font-semibold text-[var(--dsh-accent-fg)] shrink-0 pressable disabled:opacity-50"
          style={{ background: 'var(--dsh-accent)' }}
        >
          {hubBusy ? '连接中…' : hubSnap ? '刷新' : '登录管理'}
        </button>
      </div>

      {hubError && (
        <div
          className="text-xs rounded-xl px-2.5 py-1.5 flex items-start gap-1.5"
          style={{
            color: 'var(--dsh-err)',
            background: 'color-mix(in srgb, var(--dsh-err) 10%, transparent)'
          }}
        >
          <WarningCircle size={13} className="shrink-0 mt-0.5" />
          <span className="break-all">{hubError}</span>
        </div>
      )}

      {hubSnap && (
        <div className="space-y-2.5 pt-1">
          {/* Policy Controls */}
          <div className="rounded-xl p-2.5 space-y-2" style={{ background: 'var(--dsh-pill-bg)' }}>
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium dsh-text-sec">Host 全局更新模式</span>
              <div className="inline-flex items-center gap-1">
                {(['auto', 'manual', 'paused'] as RelayHostUpdateMode[]).map((m) => {
                  const active = hubSnap.policy.hostUpdateMode === m;
                  const label = m === 'auto' ? '自动' : m === 'manual' ? '仅通知' : '暂停';
                  return (
                    <button
                      key={m}
                      type="button"
                      disabled={hubBusy}
                      onClick={() =>
                        void callRelayHub(
                          '/api/hub/policy',
                          { method: 'PATCH', body: { hostUpdateMode: m } },
                          `已切换 Relay 更新模式：${label}`
                        )
                      }
                      className="px-2 py-0.5 rounded-lg text-[11px] font-medium pressable"
                      style={{
                        background: active ? 'var(--dsh-accent)' : 'transparent',
                        color: active ? '#fff' : 'var(--dsh-text-secondary)'
                      }}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium dsh-text-sec">集群调度策略</span>
              <div className="inline-flex items-center gap-1">
                {(['rolling', 'parallel'] as RelayRolloutStrategy[]).map((s) => {
                  const active = hubSnap.policy.rolloutStrategy === s;
                  const label = s === 'rolling' ? '逐台滚动' : '并行全量';
                  return (
                    <button
                      key={s}
                      type="button"
                      disabled={hubBusy}
                      onClick={() =>
                        void callRelayHub(
                          '/api/hub/policy',
                          { method: 'PATCH', body: { rolloutStrategy: s } },
                          `已切换调度策略：${label}`
                        )
                      }
                      className="px-2 py-0.5 rounded-lg text-[11px] font-medium pressable"
                      style={{
                        background: active ? 'var(--dsh-accent)' : 'transparent',
                        color: active ? '#fff' : 'var(--dsh-text-secondary)'
                      }}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium dsh-text-sec">同 Relay 设备互通</span>
              <div className="inline-flex items-center gap-1">
                {([true, false] as const).map((enabled) => {
                  const active = (hubSnap.policy.fleetDeviceSync !== false) === enabled;
                  const label = enabled ? '开启' : '关闭';
                  return (
                    <button
                      key={String(enabled)}
                      type="button"
                      disabled={hubBusy}
                      onClick={() =>
                        void callRelayHub(
                          '/api/hub/policy',
                          { method: 'PATCH', body: { fleetDeviceSync: enabled } },
                          enabled ? '已开启同 Relay 信任设备同步与发现' : '已关闭同 Relay 信任设备同步'
                        )
                      }
                      className="px-2 py-0.5 rounded-lg text-[11px] font-medium pressable"
                      style={{
                        background: active ? 'var(--dsh-accent)' : 'transparent',
                        color: active ? '#fff' : 'var(--dsh-text-secondary)'
                      }}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 text-[11px] dsh-text-ter font-mono pt-0.5">
              <span>
                Host 包：{hubSnap.catalog.targets.host
                  ? `v${hubSnap.catalog.targets.host.version}/${hubSnap.catalog.targets.host.buildId}`
                  : '未发布'}
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={hubBusy || !hubSnap.catalog.targets.host}
                  onClick={() =>
                    void callRelayHub('/api/hub/rollout', { method: 'POST', body: {} }, '已触发 Host 滚动更新')
                  }
                  className="dsh-key-btn px-2 py-0.5 text-[11px] font-sans font-medium disabled:opacity-40"
                >
                  推全量 Host
                </button>
                <button
                  type="button"
                  disabled={hubBusy || hubSnap.hosts.length === 0}
                  onClick={() =>
                    void callRelayHub(
                      '/api/hub/hosts/command',
                      { method: 'POST', body: { command: { action: 'pi_update' } } },
                      '已完成在线 Host Pi 内核批量更新'
                    )
                  }
                  className="dsh-key-btn px-2 py-0.5 text-[11px] font-sans font-medium disabled:opacity-40"
                >
                  全量升 Pi
                </button>
              </div>
            </div>
          </div>

          {hubSnap.policy.pausedReleaseId && (
            <div
              className="text-xs rounded-xl px-2.5 py-2 flex items-center justify-between gap-2"
              style={{
                color: 'var(--dsh-warn)',
                background: 'color-mix(in srgb, var(--dsh-warn) 12%, transparent)'
              }}
            >
              <span className="min-w-0">
                熔断暂停：{hubSnap.policy.pausedReason || hubSnap.policy.pausedReleaseId}
              </span>
              <button
                type="button"
                disabled={hubBusy}
                onClick={() =>
                  void callRelayHub(
                    '/api/hub/rollout',
                    { method: 'POST', body: { clearCircuitBreaker: true } },
                    '已解除熔断并继续滚动推送'
                  )
                }
                className="dsh-key-btn px-2 py-1 text-[11px] shrink-0"
              >
                解除熔断
              </button>
            </div>
          )}

          <p className="text-xs font-semibold">在线主机 · {hubSnap.hosts.length}</p>
          <div className="space-y-1.5">
            {hubSnap.hosts.length === 0 ? (
              <div className="text-xs dsh-text-ter px-1">当前没有在线 Host 连接到该 Relay</div>
            ) : (
              hubSnap.hosts.map((h) => (
                <div
                  key={h.hostId}
                  className="rounded-xl px-2.5 py-2 flex items-center justify-between gap-2"
                  style={{ background: 'var(--dsh-pill-bg)' }}
                >
                  <div className="min-w-0">
                    <div className="text-xs font-semibold truncate flex items-center gap-1.5">
                      <span>{h.hostName}</span>
                      <span className="font-mono text-[10.5px] dsh-text-ter">
                        {h.telemetry ? `v${h.telemetry.hostVersion}/${h.telemetry.hostBuildId}` : '未知'}
                      </span>
                    </div>
                    <div className="text-[11px] dsh-text-ter font-mono truncate mt-0.5">
                      {h.telemetry
                        ? `${h.telemetry.updateState} · Pi ${h.telemetry.piVersion || '?'} · 会话 ${h.telemetry.activeWorkerCount}`
                        : '等待上报遥测…'}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={hubBusy}
                      onClick={() =>
                        void callRelayHub(
                          '/api/hub/hosts/command',
                          {
                            method: 'POST',
                            body: {
                              hostIds: [h.hostId],
                              command: { action: 'host_check_update', applyIfAvailable: true }
                            }
                          },
                          `已向 ${h.hostName} 下发更新检查`
                        )
                      }
                      className="dsh-key-btn px-2 py-1 text-[11px]"
                    >
                      更新 Host
                    </button>
                    <button
                      type="button"
                      disabled={hubBusy}
                      onClick={() =>
                        void callRelayHub(
                          '/api/hub/hosts/command',
                          {
                            method: 'POST',
                            body: { hostIds: [h.hostId], command: { action: 'pi_update' } }
                          },
                          `已向 ${h.hostName} 下发 Pi 内核更新`
                        )
                      }
                      className="dsh-key-btn px-2 py-1 text-[11px]"
                    >
                      升 Pi
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
