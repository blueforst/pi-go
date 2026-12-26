import { useAppFields, useHostInfo, useSessionListHosts } from '../../store/useAppFields';
import React from 'react';
import { CaretRight, Cpu, Desktop } from '@phosphor-icons/react';
import { platformBridge } from '../../store/useAppStore';
import { useSettingsColors } from './selectors';

export function HostsPage() {
  const {
    setSettingsPage, selectHost, setActiveSheet
  } = useAppFields(
    'setSettingsPage', 'selectHost', 'setActiveSheet'
  );
  const hosts = useSessionListHosts();
  const host = useHostInfo();
  const isDesktop = platformBridge.kind === 'desktop-tauri';
  const HUE = useSettingsColors();

  return (
    <>
      {isDesktop && (
        <button
          type="button"
          onClick={() => setSettingsPage('local-env')}
          className="w-full dsh-glass-card rounded-[14px] px-3 py-2.5 flex items-center justify-between gap-2 text-left pressable dsh-row"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0"
              style={{ background: HUE.hosts.bg, color: HUE.hosts.fg }}
            >
              <Cpu size={17} />
            </span>
            <div className="min-w-0">
              <div className="text-[13.5px] font-medium truncate">本机 Host 与 Pi 内核管理</div>
              <div className="text-[11.5px] dsh-text-ter truncate">
                一键安装/启停本机 pi-go-host，安装或更新 Pi 内核
              </div>
            </div>
          </div>
          <CaretRight size={15} className="dsh-text-ter shrink-0" />
        </button>
      )}
      <div className="dsh-glass-card rounded-[14px] overflow-hidden">
        {hosts.map((h, i) => {
          const isCurrent = h.id === host?.id;
          const statusColor =
            h.status === 'online'
              ? 'var(--dsh-ok)'
              : h.status === 'connecting'
                ? 'var(--dsh-brand-blue)'
                : 'var(--dsh-text-tertiary)';
          return (
            <React.Fragment key={h.id}>
              {i > 0 && <div className="dsh-settings-divider" />}
              <button type="button" onClick={() => selectHost(h.id)} className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left pressable dsh-row">
                <div className="flex items-center gap-2 min-w-0">
                  <Desktop size={20} className="dsh-text-sec shrink-0" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="w-2 h-2 rounded-full shrink-0" style={{ background: statusColor }} />
                      <span className="text-[13.5px] font-medium truncate">{h.name}</span>
                      {h.shortStatus && (
                        <span
                          className="text-[10.5px] font-medium px-1.5 py-0.5 rounded-full shrink-0"
                          style={{
                            background: `color-mix(in srgb, ${statusColor} 13%, transparent)`,
                            color: statusColor
                          }}
                        >
                          {h.shortStatus}
                        </span>
                      )}
                    </div>
                    <div className="text-xs dsh-text-ter truncate">{h.detail}</div>
                  </div>
                </div>
                <span className="text-xs font-medium shrink-0" style={{ color: isCurrent ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)' }}>
                  {isCurrent ? '当前' : '切换'}
                </span>
              </button>
            </React.Fragment>
          );
        })}
      </div>
      <button type="button" onClick={() => setActiveSheet('pair')} className="w-full h-12 rounded-full dsh-accent-btn text-sm font-semibold">
        ＋ 连接新主机（8 位码 / 扫码 / 链接）
      </button>
    </>
  );
}
