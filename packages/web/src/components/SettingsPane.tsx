import { deferredView } from './deferredView';
import { isImeKey } from '../lib/keyboard';
import { useCallback, useRef, useState, useLayoutEffect } from 'react';
import { ArrowCounterClockwise, ArrowLeft, Check } from '@phosphor-icons/react';
import { useAppStore } from '../store/useAppStore';
import { UnsavedChangesDialog } from './settings/UnsavedChangesDialog';
import { SettingsNavigation, shouldConfirmUnsavedBack, type SettingsHeaderSaveState } from './settingsSave';
import { useAppFields } from '../store/useAppFields';
import { settingsRoutes, settingsDepth } from './settings/navigation';
import { AppearancePage } from './settings/AppearancePage';
import { DevicesPage } from './settings/DevicesPage';
import { HostsPage } from './settings/HostsPage';
import { LocalRuntimePage } from './settings/LocalRuntimePage';
import { PluginsPage } from './settings/PluginsPage';
import { RelayPage } from './settings/RelayPage';
import { SettingsHome } from './settings/SettingsHome';
import { UsagePage } from './settings/usage/UsagePage';
import { StoragePage } from './settings/StoragePage';
import { TitleSummaryPage } from './settings/TitleSummaryPage';
import { UpdatesPage } from './settings/UpdatesPage';
import { WorkspacesPage } from './settings/WorkspacesPage';

const CatalogPage = deferredView('模型与供应商', async () => (await import('./settings/CatalogPage')).CatalogPage);
const MagicContextPage = deferredView('Magic Context 设置', async () => (await import('./settings/MagicContextPage')).MagicContextPage);
const PiSettingsPage = deferredView('Pi 配置', async () => (await import('./settings/PiSettingsPage')).PiSettingsPage);

export function SettingsPane() {
  const {
    settingsPage, selectedProviderId, selectedModelId, setSettingsPage, closeSettings, providerSaving
  } = useAppFields(
    'settingsPage', 'selectedProviderId', 'selectedModelId', 'setSettingsPage', 'closeSettings', 'providerSaving'
  );
  const pageTitle = useAppStore(s => {
    const { settingsPage: page } = s;
    if (page === 'provider-detail' || page === 'model-detail') {
      const provider = s.providers.find(p => p.id === s.selectedProviderId);
      const item = page === 'provider-detail' ? provider : provider?.models.find(m => m.id === s.selectedModelId);
      if (item) return item.name;
    }
    return settingsRoutes[page].title;
  });
  const [hubQuery, setHubQuery] = useState('');
  const [relayAdmin, setRelayAdmin] = useState(false);
  const [activeSaveState, setSaveState] = useState<SettingsHeaderSaveState | null>(null);
  const [pending, setPending] = useState<{ go: () => void; back: boolean } | null>(null);
  const unsavedConfirmOpen = Boolean(pending && activeSaveState);
  const [confirmSaving, setConfirmSaving] = useState(false);
  const pageKey = `${settingsPage}:${selectedProviderId ?? ''}:${selectedModelId ?? ''}`;
  const catalog = settingsPage === 'models' || settingsPage === 'provider-detail' || settingsPage === 'model-detail';
  const scrollRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    setPending(null);
    setConfirmSaving(false);
    if (settingsPage !== 'relay') setRelayAdmin(false);
  }, [pageKey, settingsPage]);

  const navigate = useCallback((go: () => void, back = false) => {
    if (activeSaveState?.saving || confirmSaving || providerSaving || unsavedConfirmOpen) return;
    if (shouldConfirmUnsavedBack(activeSaveState)) setPending({ go, back });
    else go();
  }, [activeSaveState, confirmSaving, providerSaving, unsavedConfirmOpen]);

  const handleBack = useCallback(() => navigate(() => {
    const parent = settingsRoutes[settingsPage].parent;
    if (parent) setSettingsPage(parent);
    else closeSettings();
  }, true), [navigate, settingsPage, setSettingsPage, closeSettings]);

  const saveAndContinue = async () => {
    if (!activeSaveState || !pending || confirmSaving || activeSaveState.disabled || activeSaveState.saving) return;
    setConfirmSaving(true);
    try {
      const ok = await activeSaveState.onSave();
      // A Host change unmounts the settings tree. Never navigate a new tree.
      if (ok && scrollRef.current && useAppStore.getState().settingsPage === settingsPage) pending.go();
    } finally {
      setConfirmSaving(false);
      setPending(null);
    }
  };

  // Key handlers must see the same save state as the painted header, even
  // when Escape immediately follows the host's save acknowledgement.
  useLayoutEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeKey(e)) return;
      const st = useAppStore.getState();
      if (st.activeSheet || st.pendingUiRequests.length > 0) return;

      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') {
        if (unsavedConfirmOpen) {
          e.preventDefault();
        } else if (activeSaveState?.visible) {
          e.preventDefault();
          if (activeSaveState.dirty && !activeSaveState.disabled && !activeSaveState.saving) {
            void activeSaveState.onSave();
          }
        }
        return;
      }

      if (e.key !== 'Escape') return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (unsavedConfirmOpen) {
        e.preventDefault();
        if (!confirmSaving) setPending(null);
        return;
      }
      if (st.leftOpenOverlay) {
        e.preventDefault();
        st.setLeftOpenOverlay(false);
        return;
      }
      e.preventDefault();
      handleBack();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleBack, unsavedConfirmOpen, confirmSaving, activeSaveState]);

  const currentDepth = settingsDepth(settingsPage);
  const prevPageRef = useRef({ page: settingsPage, depth: currentDepth });
  const navDirRef = useRef<'push' | 'pop' | 'none'>('none');
  if (prevPageRef.current.page !== settingsPage) {
    navDirRef.current = currentDepth < prevPageRef.current.depth ? 'pop' : 'push';
    prevPageRef.current = { page: settingsPage, depth: currentDepth };
  }
  const pageAnimClass =
    navDirRef.current === 'push' ? 'dsh-page-push' : navDirRef.current === 'pop' ? 'dsh-page-pop' : '';

  return (
    <div className="flex-1 flex flex-col min-w-0 relative h-full">
      <div className="absolute inset-x-0 top-0 h-14 dsh-top-fade z-10" />
      <header inert={unsavedConfirmOpen} className="absolute inset-x-0 top-0 z-20 px-3 pt-2 flex items-center justify-between gap-2 pointer-events-none">
        <div className="flex items-center gap-2 pointer-events-auto min-w-0">
          <button
            type="button"
            onClick={handleBack}
            disabled={activeSaveState?.saving || confirmSaving || providerSaving}
            title={settingsPage === 'hub' ? '关闭设置 (Esc)' : '返回上一页 (Esc)'}
            aria-label={settingsPage === 'hub' ? '关闭设置' : '返回上一页'}
            className="w-8 h-8 rounded-full dsh-glass-pill flex items-center justify-center pressable shrink-0"
          >
            <ArrowLeft size={18} />
          </button>
          <span className="h-8 px-3 rounded-full dsh-glass-pill flex items-center text-[13.5px] font-semibold overflow-hidden min-w-0 max-w-[260px] sm:max-w-[380px]">
            <span key={pageKey} className="dsh-title-enter truncate">
              {pageTitle}
            </span>
          </span>
        </div>
        {settingsPage === 'hub' ? (
          <button
            type="button"
            onClick={closeSettings}
            title="关闭设置 (Esc)"
            className="dsh-glass-pill rounded-full px-2.5 py-1.5 text-xs font-medium pointer-events-auto pressable shrink-0"
          >
            完成
          </button>
        ) : activeSaveState?.visible ? (
          <div className="flex items-center gap-1.5 pointer-events-auto shrink-0">
            {activeSaveState.dirty && activeSaveState.onRevert && !activeSaveState.saving && (
              <button
                type="button"
                onClick={() => activeSaveState.onRevert?.()}
                title="撤销未保存的修改"
                className="h-8 px-2.5 rounded-full dsh-glass-pill text-xs font-medium dsh-text-sec inline-flex items-center gap-1 pressable"
              >
                <ArrowCounterClockwise size={13} />
                <span className="hidden sm:inline">撤销</span>
              </button>
            )}
            <button
              type="button"
              disabled={activeSaveState.saving || Boolean(activeSaveState.disabled) || !activeSaveState.dirty}
              onClick={() => void activeSaveState.onSave()}
              aria-busy={activeSaveState.saving}
              title={activeSaveState.saving ? '保存中…' : activeSaveState.dirty ? '保存更改 (⌘/Ctrl+S)' : '当前无未保存修改'}
              className={`h-8 px-3.5 rounded-full text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 pressable transition-all ${
                activeSaveState.dirty || activeSaveState.saving
                  ? 'dsh-accent-btn'
                  : 'dsh-glass-pill dsh-text-ter'
              } disabled:cursor-default disabled:opacity-55`}
            >
              {activeSaveState.saving ? (
                <span
                  className="quiet-arc"
                  style={{
                    width: 12,
                    height: 12,
                    borderColor: 'color-mix(in srgb, currentColor 28%, transparent)',
                    borderTopColor: 'currentColor'
                  }}
                />
              ) : activeSaveState.dirty ? (
                <span className="w-1.5 h-1.5 rounded-full bg-current opacity-90" />
              ) : (
                <Check size={12} weight="bold" />
              )}
              <span>{activeSaveState.saving ? '保存中…' : activeSaveState.label || '保存'}</span>
            </button>
          </div>
        ) : null}
      </header>

      <div ref={scrollRef} inert={unsavedConfirmOpen} className="flex-1 overflow-y-auto quiet-scroll px-3 pt-14 pb-8 overflow-x-hidden">
        <SettingsNavigation.Provider value={navigate}>
          <fieldset
            key={catalog ? 'catalog' : settingsPage}
            disabled={providerSaving}
            aria-busy={providerSaving}
            className={`min-w-0 w-full ${settingsPage === 'usage' ? 'max-w-[896px]' : 'max-w-[640px]'} mx-auto space-y-3.5 ${pageAnimClass}`}
          >
            {activeSaveState?.conflict && (
              <div role="alert" className="dsh-glass-card p-3 text-xs rounded-xl" style={{ color: 'var(--dsh-warn)' }}>
                宿主机上的配置已更新。已保留当前草稿，保存会覆盖这些更新。点击撤销可载入最新配置。
              </div>
            )}
            {settingsPage === 'hub' && <SettingsHome hubQuery={hubQuery} setHubQuery={setHubQuery} />}
            {catalog && <CatalogPage onSaveState={setSaveState} />}
            {settingsPage === 'workspaces' && <WorkspacesPage />}
            {settingsPage === 'appearance' && <AppearancePage />}
            {settingsPage === 'local-env' && <LocalRuntimePage />}
            {settingsPage === 'hosts' && <HostsPage />}
            {settingsPage === 'relay' && <RelayPage openAdmin={relayAdmin} onSaveState={setSaveState} />}
            {settingsPage === 'devices' && <DevicesPage />}
            {settingsPage === 'plugins' && <PluginsPage />}
            {settingsPage === 'plugin-magic-context' && <MagicContextPage onSaveState={setSaveState} />}
            {settingsPage === 'pi-settings' && <PiSettingsPage onSaveState={setSaveState} />}
            {settingsPage === 'title-summary' && <TitleSummaryPage onSaveState={setSaveState} />}
            {settingsPage === 'usage' && <UsagePage />}
            {settingsPage === 'data' && <StoragePage />}
            {settingsPage === 'about' && (
              <UpdatesPage onOpenRelayAdmin={() => {
                setRelayAdmin(true);
                setSettingsPage('relay');
              }} />
            )}
          </fieldset>
        </SettingsNavigation.Provider>
      </div>

      {pending && activeSaveState && (
        <UnsavedChangesDialog
          pageTitle={pageTitle}
          back={pending.back}
          saving={confirmSaving || activeSaveState.saving}
          disabled={Boolean(activeSaveState.disabled)}
          onCancel={() => setPending(null)}
          onDiscard={() => {
            activeSaveState.onRevert?.();
            setPending(null);
            pending.go();
          }}
          onSave={() => void saveAndContinue()}
        />
      )}
    </div>
  );
}
