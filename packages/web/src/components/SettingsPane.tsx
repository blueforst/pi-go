import { useCallback, useEffect, useRef, useState, useLayoutEffect } from 'react';
import { ArrowCounterClockwise, ArrowLeft, Check, WarningCircle, X } from '@phosphor-icons/react';
import { useAppStore } from '../store/useAppStore';
import { shouldConfirmUnsavedBack, type SettingsHeaderSaveState } from './settingsSave';
import { useAppFields } from '../store/useAppFields';
import { settingsRoutes, settingsDepth } from './settings/navigation';
import { AppearancePage } from './settings/AppearancePage';
import { CatalogPage } from './settings/CatalogPage';
import { DevicesPage } from './settings/DevicesPage';
import { HostsPage } from './settings/HostsPage';
import { LocalRuntimePage } from './settings/LocalRuntimePage';
import { MagicContextPage } from './settings/MagicContextPage';
import { PiSettingsPage } from './settings/PiSettingsPage';
import { PluginsPage } from './settings/PluginsPage';
import { RelayPage } from './settings/RelayPage';
import { SettingsHome } from './settings/SettingsHome';
import { StoragePage } from './settings/StoragePage';
import { TitleSummaryPage } from './settings/TitleSummaryPage';
import { UpdatesPage } from './settings/UpdatesPage';
import { WorkspacesPage } from './settings/WorkspacesPage';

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
  const [unsavedConfirmOpen, setUnsavedConfirmOpen] = useState(false);
  const [confirmSaving, setConfirmSaving] = useState(false);
  const pageKey = `${settingsPage}:${selectedProviderId ?? ''}:${selectedModelId ?? ''}`;
  const catalog = settingsPage === 'models' || settingsPage === 'provider-detail' || settingsPage === 'model-detail';
  const scrollRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    setUnsavedConfirmOpen(false);
    setConfirmSaving(false);
    if (settingsPage !== 'relay') setRelayAdmin(false);
  }, [pageKey, settingsPage]);

  const performBack = useCallback(() => {
    setUnsavedConfirmOpen(false);
    const parent = settingsRoutes[settingsPage].parent;
    if (parent) setSettingsPage(parent);
    else closeSettings();
  }, [settingsPage, setSettingsPage, closeSettings]);

  const handleBack = useCallback(() => {
    if (activeSaveState?.saving || confirmSaving || providerSaving) return;
    if (shouldConfirmUnsavedBack(activeSaveState)) {
      setUnsavedConfirmOpen(true);
      return;
    }
    performBack();
  }, [activeSaveState, confirmSaving, providerSaving, performBack]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const st = useAppStore.getState();
      if (st.activeSheet || st.pendingUiRequests.length > 0) return;

      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') {
        if (!unsavedConfirmOpen && activeSaveState?.visible) {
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
        if (!confirmSaving) setUnsavedConfirmOpen(false);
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
      <header className="absolute inset-x-0 top-0 z-20 px-3 pt-2 flex items-center justify-between gap-2 pointer-events-none">
        <div className="flex items-center gap-2 pointer-events-auto min-w-0">
          <button
            type="button"
            onClick={handleBack}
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
              title={activeSaveState.dirty ? '保存更改 (⌘/Ctrl+S)' : '当前无未保存修改'}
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

      <div ref={scrollRef} className="flex-1 overflow-y-auto quiet-scroll px-3 pt-14 pb-8 overflow-x-hidden">
        <fieldset
          key={catalog ? 'catalog' : settingsPage}
          disabled={providerSaving}
          aria-busy={providerSaving}
          className={`min-w-0 max-w-[640px] mx-auto space-y-3.5 ${pageAnimClass}`}
        >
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
          {settingsPage === 'data' && <StoragePage />}
          {settingsPage === 'about' && (
            <UpdatesPage onOpenRelayAdmin={() => {
              setRelayAdmin(true);
              setSettingsPage('relay');
            }} />
          )}
        </fieldset>
      </div>

      {unsavedConfirmOpen && activeSaveState && (
        <div
          className="dsh-modal-backdrop fixed inset-0 z-50 flex items-end sm:items-center justify-center p-3"
          style={{ background: 'rgba(16, 22, 36, 0.34)', backdropFilter: 'blur(4px)' }}
          onClick={() => {
            if (!confirmSaving) setUnsavedConfirmOpen(false);
          }}
        >
          <div
            className="dsh-modal-sheet dsh-composer rounded-[20px] w-full max-w-[380px] p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-labelledby="settings-unsaved-title"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <WarningCircle size={18} weight="fill" className="shrink-0" style={{ color: 'var(--dsh-warn)' }} />
                <span id="settings-unsaved-title" className="text-[14.5px] font-semibold truncate">
                  有未保存的更改
                </span>
              </div>
              <button
                type="button"
                disabled={confirmSaving}
                onClick={() => setUnsavedConfirmOpen(false)}
                className="w-7 h-7 rounded-full flex items-center justify-center pressable disabled:opacity-45 shrink-0"
                style={{ background: 'var(--dsh-pill-bg)' }}
                aria-label="继续编辑"
              >
                <X size={14} />
              </button>
            </div>
            <div className="text-[12.5px] dsh-text-sec leading-relaxed">
              「{pageTitle}」还有未保存的修改，返回上一级前是否保存？
            </div>
            {activeSaveState.disabled && (
              <div
                className="text-[11.5px] rounded-xl px-2.5 py-1.5"
                style={{
                  color: 'var(--dsh-warn)',
                  background: 'color-mix(in srgb, var(--dsh-warn) 12%, transparent)'
                }}
              >
                当前存在校验错误或未连接宿主机，暂无法保存；可继续编辑或放弃更改。
              </div>
            )}
            <div className="flex items-center justify-end gap-2 pt-1 flex-wrap">
              <button
                type="button"
                disabled={confirmSaving}
                onClick={() => setUnsavedConfirmOpen(false)}
                className="h-8 px-3 rounded-full text-xs font-medium dsh-text-sec pressable disabled:opacity-50"
                style={{ background: 'var(--dsh-pill-bg)' }}
              >
                继续编辑
              </button>
              <button
                type="button"
                disabled={confirmSaving}
                onClick={() => {
                  activeSaveState.onRevert?.();
                  performBack();
                }}
                className="h-8 px-3 rounded-full text-xs font-medium pressable disabled:opacity-50"
                style={{
                  background: 'color-mix(in srgb, var(--dsh-err) 12%, transparent)',
                  color: 'var(--dsh-err)'
                }}
              >
                放弃更改
              </button>
              <button
                type="button"
                disabled={confirmSaving || activeSaveState.saving || Boolean(activeSaveState.disabled)}
                onClick={() => {
                  void (async () => {
                    setConfirmSaving(true);
                    try {
                      const ok = await activeSaveState.onSave();
                      if (ok) {
                        performBack();
                      } else {
                        setUnsavedConfirmOpen(false);
                      }
                    } finally {
                      setConfirmSaving(false);
                    }
                  })();
                }}
                className="h-8 px-3.5 rounded-full dsh-accent-btn text-xs font-semibold inline-flex items-center gap-1.5 pressable disabled:opacity-50"
              >
                {confirmSaving && (
                  <span
                    className="quiet-arc"
                    style={{
                      width: 12,
                      height: 12,
                      borderColor: 'color-mix(in srgb, currentColor 28%, transparent)',
                      borderTopColor: 'currentColor'
                    }}
                  />
                )}
                <span>{confirmSaving ? '保存中…' : '保存并返回'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
