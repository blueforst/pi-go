import { useAppFields, useHostInfo } from '../../store/useAppFields';
import { useCallback, useContext, useMemo, useState } from 'react';
import { CaretRight, Desktop, ShieldCheck } from '@phosphor-icons/react';
import { deferredView } from '../deferredView';
import { isLocalHostRoute, relayAddress } from '../../lib/connectionAddress';
import { platformBridge } from '../../lib/runtime';
import { SettingsNavigation, useSettingsSave, type SettingsSaveListener } from '../settingsSave';
import { PairingLinkForm } from '../PairingLinkForm';
import { RelayConnectionTest } from './RelayConnectionTest';

const RelayHub = deferredView('Relay 主机管理', async () => (await import('./RelayHub')).RelayHub);

export function RelayPage({ onSaveState, openAdmin }: { onSaveState: SettingsSaveListener; openAdmin: boolean }) {
  const {
    relayUrl, connectSavedHost, setRelayUrl, showToast
  } = useAppFields(
    'relayUrl', 'connectSavedHost', 'setRelayUrl', 'showToast'
  );
  const host = useHostInfo();
  const [relayDraft, setRelayDraft] = useState(relayUrl);
  const [hostOpen, setHostOpen] = useState(false);
  const [hubOpen, setHubOpen] = useState(openAdmin);
  const navigate = useContext(SettingsNavigation);
  const activeRelayHttpBase = useMemo(() => {
    const raw = relayAddress(host?.relayUrl || '') || relayAddress(relayUrl);
    if (raw) return raw;
    if (platformBridge.kind === 'web' && typeof window !== 'undefined' && window.location?.protocol?.startsWith('http')) {
      return new URL('./', window.location.href).href.replace(/\/+$/, '');
    }
    return '';
  }, [host?.relayUrl, relayUrl]);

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
    <div className="space-y-3.5">
      <section className="dsh-glass-card rounded-2xl p-4 space-y-2">
        <h2 className="text-[15px] font-semibold">链接直连</h2>
        <PairingLinkForm />
      </section>

      <section className="dsh-glass-card rounded-2xl p-4 space-y-2.5">
        <label htmlFor="default-relay" className="block text-[15px] font-semibold">新设备默认 Relay 地址</label>
        <input id="default-relay" type="url" placeholder="https://pi.example.com" value={relayDraft}
          autoCapitalize="none" spellCheck={false} onChange={e => setRelayDraft(e.target.value)}
          className="settings-url" />
        {/* Changing the draft cancels the old socket and clears its result, including on undo. */}
        <RelayConnectionTest key={relayDraft} address={relayDraft} dirty={relayDirty} />
      </section>

      <div className="dsh-glass-card rounded-2xl overflow-hidden">
        {host && (
          <section className="dsh-hair-b">
            <button type="button" className="settings-disclosure dsh-row" aria-expanded={hostOpen}
              onClick={() => setHostOpen(v => !v)}>
              <Desktop size={20} className="shrink-0 dsh-text-sec" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{host.name} 的连接地址</span>
                <span className="block truncate text-xs dsh-text-sec mt-1">{host.relayUrl || '未设置'}</span>
              </span>
              <CaretRight size={15} className="dsh-chevron dsh-text-ter shrink-0" />
            </button>
            {hostOpen && (
              <form key={host.relayUrl} className="p-4 dsh-hair-t space-y-2.5" onSubmit={e => {
                e.preventDefault();
                const address = String(new FormData(e.currentTarget).get('address') ?? '').trim();
                const next = isLocalHostRoute(address) ? address : relayAddress(address);
                if (!next) {
                  showToast('请输入有效的 Relay 地址，例如 https://pi.example.com');
                  return;
                }
                navigate(() => { void connectSavedHost(host.id, next); });
              }}>
                <input className="settings-url" name="address" aria-label={`${host.name} 的连接地址`}
                  defaultValue={host.relayUrl} autoCapitalize="none" spellCheck={false} />
                <div className="flex items-center justify-between gap-3 text-xs dsh-text-sec">
                  <span>连接并同步成功后才会保存地址</span>
                  <button type="submit" className="shrink-0 px-3 h-9 rounded-[10px] dsh-soft-btn font-medium">连接并保存</button>
                </div>
              </form>
            )}
          </section>
        )}

        <section>
          <button type="button" className="settings-disclosure dsh-row" aria-expanded={hubOpen}
            onClick={() => setHubOpen(v => !v)}>
            <ShieldCheck size={20} className="shrink-0 dsh-text-sec" />
            <span className="min-w-0 flex-1">
              <span className="block font-medium">Relay Host 中枢（管理员）</span>
              <span className="block text-xs dsh-text-sec mt-1">
                {hubOpen ? <bdi className="break-all">{activeRelayHttpBase || '请先保存 Relay 地址'}</bdi> : '查看在线主机，管理批量更新'}
              </span>
            </span>
            <CaretRight size={15} className="dsh-chevron dsh-text-ter shrink-0" />
          </button>
          {hubOpen && <RelayHub key={activeRelayHttpBase} base={activeRelayHttpBase} />}
        </section>
      </div>
    </div>
  );
}
