import { useAppFields } from '../../store/useAppFields';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import React from 'react';
import { WarningCircle } from '@phosphor-icons/react';

export function DevicesPage() {
  const {
    trustedDevices, hostFleetDeviceSync, relayFleetSyncEnabled, hostFleetSyncSaving,
    setHostFleetDeviceSync, revokeDevice, revokingDevice, connectedHostId
  } = useAppFields(
    'trustedDevices', 'hostFleetDeviceSync', 'relayFleetSyncEnabled', 'hostFleetSyncSaving',
    'setHostFleetDeviceSync', 'revokeDevice', 'revokingDevice', 'connectedHostId'
  );

  return (
    <div className="space-y-3">
      <div className="dsh-glass-card rounded-[14px] p-3 space-y-2">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[13.5px] font-medium">同 Relay 信任设备自动同步</div>
            <div className="text-xs dsh-text-ter mt-0.5 leading-relaxed">
              开启后，配对任意一台同 Relay 主机即可自动发现并连接其他已开启同步的主机；吊销设备也会同步生效。
            </div>
          </div>
          <button
            aria-pressed={hostFleetDeviceSync}
            type="button"
            disabled={!connectedHostId || hostFleetSyncSaving}
            onClick={() => void setHostFleetDeviceSync(!hostFleetDeviceSync)}
            aria-label="开关同 Relay 信任设备自动同步"
            className="pressable shrink-0 disabled:opacity-45"
          >
            <ToggleSwitch on={hostFleetDeviceSync} />
          </button>
        </div>
        {connectedHostId && !relayFleetSyncEnabled && (
          <div
            className="text-xs rounded-xl px-2.5 py-1.5 flex items-start gap-1.5"
            style={{
              color: 'var(--dsh-warn)',
              background: 'color-mix(in srgb, var(--dsh-warn) 11%, transparent)'
            }}
          >
            <WarningCircle size={13} className="shrink-0 mt-0.5" />
            <span>当前 Relay 管理员已全局关闭“同 Relay 设备互通”，本机同步暂未生效。</span>
          </div>
        )}
      </div>

      <div className="dsh-glass-card rounded-[14px] overflow-hidden">
        {trustedDevices.length === 0 ? (
          <div className="px-3 py-4 text-xs dsh-text-ter text-center">
            {connectedHostId ? '当前主机暂无已信任设备' : '连接宿主机后可查看与管理已信任设备'}
          </div>
        ) : (
          trustedDevices.map((d, i) => (
            <React.Fragment key={d.id}>
              {i > 0 && <div className="dsh-settings-divider" />}
              <div className="px-3 py-2 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-medium truncate">{d.name}</div>
                  <div className="text-xs dsh-text-ter font-mono truncate">{d.platform} · {d.publicKey}</div>
                </div>
                {!d.name.includes('当前') && (
                  <button type="button" disabled={Boolean(revokingDevice)} onClick={() => void revokeDevice(d.id)} className="px-3 py-1.5 rounded-full text-xs font-medium shrink-0 pressable" style={{ background: 'color-mix(in srgb, var(--dsh-err) 12%, transparent)', color: 'var(--dsh-err)' }}>
                    {revokingDevice?.id === d.id ? '吊销中…' : '吊销'}
                  </button>
                )}
              </div>
            </React.Fragment>
          ))
        )}
      </div>
    </div>
  );
}
