import { useAppFields, useHostInfo } from '../../store/useAppFields';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { CaretRight, WarningCircle } from '@phosphor-icons/react';
import {
  normalizeRelayHttpBase,
  type RelayHostUpdateMode,
  type RelayHubSnapshot,
  type RelayRolloutStrategy
} from '@pi-go/protocol';
import { isLocalHostRoute, relayAddress } from '../../lib/connectionAddress';
import { platformBridge } from '../../lib/runtime';
import { useSettingsSave, type SettingsSaveListener } from '../settingsSave';
import { PairingLinkForm } from '../PairingLinkForm';
import { RelayConnectionTest } from './RelayConnectionTest';

export function RelayPage({ onSaveState, openAdmin }: { onSaveState: SettingsSaveListener; openAdmin: boolean }) {
  const {
    relayUrl, connectSavedHost, setRelayUrl, showToast
  } = useAppFields(
    'relayUrl', 'connectSavedHost', 'setRelayUrl', 'showToast'
  );
  const host = useHostInfo();
  const [relayDraft, setRelayDraft] = useState(relayUrl);
  const [hostRelayDraft, setHostRelayDraft] = useState('');
  useEffect(() => {
    setHostRelayDraft(host?.relayUrl ?? '');
  }, [host?.id, host?.relayUrl]);

  // Optional lightweight Relay Host Hub admin access (primarily CLI/agent-driven, available here on demand)
  const [hubOpen, setHubOpen] = useState(openAdmin);
  const [hubSecret, setHubSecret] = useState('');
  const [hubSnap, setHubSnap] = useState<RelayHubSnapshot | null>(null);
  const [hubBusy, setHubBusy] = useState(false);
  const [hubError, setHubError] = useState<string | null>(null);

  const activeRelayHttpBase = useMemo(() => {
    const raw = relayAddress(host?.relayUrl || '') || relayUrl;
    if (raw) return normalizeRelayHttpBase(raw);
    if (platformBridge.kind === 'web' && typeof window !== 'undefined' && window.location?.protocol?.startsWith('http')) {
      return new URL('./', window.location.href).href.replace(/\/+$/, '');
    }
    return '';
  }, [host?.relayUrl, relayUrl]);

  const callRelayHub = async (
    apiPath: string,
    init?: { method?: string; body?: unknown },
    toastMsg?: string
  ): Promise<void> => {
    const base = activeRelayHttpBase;
    const sec = hubSecret.trim();
    if (!base) {
      setHubError('未配置 Relay 地址');
      return;
    }
    if (!sec) {
      setHubError('请输入 RELAY_SECRET');
      return;
    }
    setHubBusy(true);
    setHubError(null);
    try {
      const res = await fetch(`${base}${apiPath}`, {
        method: init?.method ?? 'GET',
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
      setHubError(err instanceof Error ? err.message : String(err));
    } finally {
      setHubBusy(false);
    }
  };
  const relayDirty = useMemo(() => {
    return relayDraft.trim().replace(/\/+$/, '') !== (relayUrl || '').trim().replace(/\/+$/, '');
  }, [relayDraft, relayUrl]);

  const handleSaveRelayUrl = useCallback((): boolean => {
    const clean = relayAddress(relayDraft);
    if (!clean && relayDraft.trim()) {
      showToast('请输入有效的 Relay 地址，例如 https://pi.example.com');
      return false;
    }
    setRelayUrl(clean);
    setRelayDraft(clean);
    showToast('已保存默认 Relay 地址');
    return true;
  }, [relayDraft, setRelayUrl, showToast]);

  const handleRevertRelayUrl = useCallback(() => {
    setRelayDraft(relayUrl);
  }, [relayUrl]);

  useSettingsSave(onSaveState, {
    visible: true, dirty: relayDirty, saving: false,
    onSave: handleSaveRelayUrl, onRevert: handleRevertRelayUrl
  });

  return (
    <div className="space-y-3">
      <div className="dsh-glass-card rounded-[14px] p-3 space-y-2">
        <label htmlFor="default-relay" className="block text-xs font-semibold">新设备默认 Relay 地址</label>
        <input id="default-relay" type="url" placeholder="https://pi.example.com" value={relayDraft}
          autoCapitalize="none" spellCheck={false} onChange={e => setRelayDraft(e.target.value)}
          className="w-full rounded-xl px-2.5 py-1.5 text-sm font-mono focus-visible:outline-[var(--dsh-accent)]"
          style={{ background: 'var(--dsh-pill-bg)' }} />
        {/* Changing the draft cancels the old socket and clears its result, including on undo. */}
        <RelayConnectionTest key={relayDraft} address={relayDraft} dirty={relayDirty} />
        {host && (
          <div className="space-y-2 pt-3">
            <label htmlFor="host-relay" className="text-xs font-semibold">{host.name} 的连接地址</label>
            <input id="host-relay" value={hostRelayDraft} onChange={e => setHostRelayDraft(e.target.value)}
              className="w-full rounded-xl px-2.5 py-1.5 text-sm font-mono" style={{ background: 'var(--dsh-pill-bg)' }} />
            <div className="flex items-center justify-between gap-2 text-xs dsh-text-ter">
              <span>连接并同步成功后才会保存新地址</span>
              <button type="button" className="shrink-0 px-3 py-1.5 rounded-full dsh-accent-btn font-semibold"
                onClick={() => {
                  const next = isLocalHostRoute(hostRelayDraft) ? hostRelayDraft : relayAddress(hostRelayDraft);
                  if (!next) {
                    showToast('请输入有效的 Relay 地址，例如 https://pi.example.com');
                    return;
                  }
                  void connectSavedHost(host.id, next);
                }}>
                {hostRelayDraft === host.relayUrl ? '重新连接' : '连接并保存'}
              </button>
            </div>
          </div>
        )}
      </div>

      <section className="dsh-glass-card rounded-[14px] p-3 space-y-2">
        <h2 className="text-xs font-semibold">链接直连</h2>
        <PairingLinkForm />
      </section>

      {/* Compact optional Relay Host Hub drawer (CLI/Agent primary, UI available on demand) */}
      <div className="dsh-glass-card rounded-[14px] overflow-hidden">
        <button
          type="button"
          onClick={() => setHubOpen((v) => !v)}
          className="w-full px-3 py-2.5 flex items-center justify-between gap-2 text-left pressable dsh-row"
        >
          <div className="min-w-0">
            <div className="text-[13.5px] font-medium flex items-center gap-1.5">
              <span>Relay Host 中枢（管理员）</span>
              {hubSnap && (
                <span
                  className="text-[10.5px] font-medium px-2 py-0.5 rounded-full"
                  style={{
                    background: 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)',
                    color: 'var(--dsh-ok)'
                  }}
                >
                  {hubSnap.hosts.length} 台在线
                </span>
              )}
            </div>
            <div className="text-[11.5px] dsh-text-ter truncate mt-0.5">
              统一查看在线 Host、切换滚动更新策略或批量更新 Pi 内核（也支持 CLI 远程操作）
            </div>
          </div>
          <CaretRight size={14} className={`dsh-chevron dsh-text-ter shrink-0 ${hubOpen ? 'rotate-90' : ''}`} />
        </button>

        {hubOpen && (
          <div className="px-3 pb-3 pt-2 dsh-hair-t space-y-2.5">
            <div className="flex items-center gap-2">
              <input
                type="password"
                value={hubSecret}
                onChange={(e) => setHubSecret(e.target.value)}
                placeholder="输入 RELAY_SECRET 解锁中枢管理"
                className="flex-1 min-w-0 rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
                style={{ background: 'var(--dsh-pill-bg)' }}
              />
              <button
                type="button"
                disabled={hubBusy}
                onClick={() => void callRelayHub('/api/hub/status')}
                className="h-8 px-3 rounded-xl text-xs font-semibold text-white shrink-0 pressable disabled:opacity-50"
                style={{ background: 'var(--dsh-accent)' }}
              >
                {hubBusy ? '连接中…' : hubSnap ? '刷新' : '连接'}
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

                {/* Online Hosts Fleet */}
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
        )}
      </div>
    </div>
  );
}
