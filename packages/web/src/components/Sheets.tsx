import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, Check, FolderPlus, FolderSimple, X } from '@phosphor-icons/react';
import { useShallow } from 'zustand/react/shallow';
import { relayAddress } from '../lib/connectionAddress';
import { workspaceName, workspacePathKey } from '../lib/workspacePath';
import { liveTransport, platformBridge } from '../lib/runtime';
import { useAppStore } from '../store/useAppStore';

export function Sheets() {
  const {
    activeSheet,
    mermaidModalSvg,
    relayUrl,
    setRelayUrl,
    prefillPairCode,
    motionLevel,
    pendingUiRequests,
    hosts,
    activeHostId,
    blankWsId,
    setActiveSheet,
    setBlankWsId,
    setRightOpen,
    setRightView,
    setDetailTab,
    addWorkspaceToActiveHost,
    pairHostWithShortCode,
    clearPrefillPairCode,
    respondExtensionUi,
    showToast
  } = useAppStore(
    useShallow((s) => ({
      activeSheet: s.activeSheet,
      mermaidModalSvg: s.mermaidModalSvg,
      relayUrl: s.relayUrl,
      setRelayUrl: s.setRelayUrl,
      prefillPairCode: s.prefillPairCode,
      motionLevel: s.motionLevel,
      pendingUiRequests: s.pendingUiRequests,
      hosts: s.hosts,
      activeHostId: s.activeHostId,
      blankWsId: s.blankWsId,
      setActiveSheet: s.setActiveSheet,
      setBlankWsId: s.setBlankWsId,
      setRightOpen: s.setRightOpen,
      setRightView: s.setRightView,
      setDetailTab: s.setDetailTab,
      addWorkspaceToActiveHost: s.addWorkspaceToActiveHost,
      pairHostWithShortCode: s.pairHostWithShortCode,
      clearPrefillPairCode: s.clearPrefillPairCode,
      respondExtensionUi: s.respondExtensionUi,
      showToast: s.showToast
    }))
  );

  const native = platformBridge.kind !== 'web';
  const [pairRelay, setPairRelay] = useState(relayUrl);
  const [pairCode, setPairCode] = useState('');
  const [pairSas, setPairSas] = useState<string | null>(null);
  const pairAttempt = useRef<AbortController | null>(null);
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [pickerPath, setPickerPath] = useState('~');
  const [pickerParent, setPickerParent] = useState<string | null>(null);
  const [pickerName, setPickerName] = useState('');
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [pickerBusy, setPickerBusy] = useState(false);
  const [creatingDir, setCreatingDir] = useState(false);
  const [newDirName, setNewDirName] = useState('');
  const [remoteDirs, setRemoteDirs] = useState<Array<{ name: string; path: string }>>([]);
  const [mmdZoom, setMmdZoom] = useState(1.1);
  const [renderedSheet, setRenderedSheet] = useState(activeSheet);
  const [closing, setClosing] = useState(false);
  const [extDraft, setExtDraft] = useState('');

  const activeHost = hosts.find((h) => h.id === activeHostId) ?? hosts[0] ?? null;
  const hostWorkspaces = activeHost?.workspaces ?? [];
  const activeExtReq = pendingUiRequests[0] ?? null;
  useLayoutEffect(() => {
    setExtDraft(activeExtReq?.kind === 'editor' && typeof activeExtReq.payload.prefill === 'string'
      ? activeExtReq.payload.prefill : '');
  }, [activeHostId, activeExtReq?.sessionId, activeExtReq?.requestId, activeExtReq?.payload]);

  useEffect(() => {
    if (activeSheet) {
      setRenderedSheet(activeSheet);
      setClosing(false);
      return;
    }
    if (!renderedSheet) return;
    const exitMs = motionLevel === 'reduced' ? 0 : motionLevel === 'lively' ? 230 : 190;
    if (exitMs === 0) {
      setRenderedSheet(null);
      setClosing(false);
      return;
    }
    setClosing(true);
    const timer = window.setTimeout(() => {
      setRenderedSheet(null);
      setClosing(false);
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [activeSheet, renderedSheet, motionLevel]);

  useEffect(() => {
    if (activeSheet === 'pair' && prefillPairCode) {
      setPairCode(prefillPairCode);
      clearPrefillPairCode();
    }
  }, [activeSheet, prefillPairCode, clearPrefillPairCode]);

  useEffect(() => {
    if (activeSheet === 'pair') {
      setPairRelay(relayUrl);
    } else {
      setPairCode('');
      setPairSas(null);
      setPairBusy(false);
      setPairError(null);
    }
  }, [activeSheet, relayUrl]);

  // Escape, backdrop, navigation and unmount all end a pending pairing.
  useLayoutEffect(() => {
    if (activeSheet !== 'pair') return;
    return () => {
      pairAttempt.current?.abort();
      pairAttempt.current = null;
    };
  }, [activeSheet]);

  // Includes identity lookup, before the transport starts its own timer.
  useEffect(() => {
    if (!pairBusy) return;
    const timer = window.setTimeout(() => {
      pairAttempt.current?.abort();
      setPairBusy(false);
      setPairError('连接超时：中继没有响应，请确认配对码未过期、Relay 地址可达');
    }, 20000);
    return () => window.clearTimeout(timer);
  }, [pairBusy]);

  useEffect(() => {
    if (!activeSheet && !activeExtReq) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        if (activeExtReq && !activeSheet) {
          void respondExtensionUi(activeExtReq, { cancelled: true });
          return;
        }
        setPairSas(null);
        setActiveSheet(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeSheet, setActiveSheet, activeExtReq, respondExtensionUi]);

  // Initialize picker path to active workspace when opening
  useEffect(() => {
    if (activeSheet !== 'picker') return;
    const curWs = hostWorkspaces.find((w) => w.id === blankWsId) ?? hostWorkspaces[0];
    setPickerPath(curWs?.path || '~');
    setPickerName('');
    setPickerError(null);
    setCreatingDir(false);
    setNewDirName('');
  }, [activeSheet]);

  useEffect(() => {
    if (activeSheet !== 'picker' || !liveTransport.isConnected) return;
    const queryPath = pickerPath.trim();
    if (!queryPath) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setPickerLoading(true);
      setPickerError(null);
      void liveTransport
        .rpc<{ path: string; parent?: string; directories: Array<{ name: string; path: string }> }>({
          method: 'directoryPicker.list',
          params: { path: queryPath }
        })
        .then((res) => {
          if (cancelled) return;
          setPickerLoading(false);
          if (res.path && workspacePathKey(res.path) !== workspacePathKey(queryPath)) setPickerPath(res.path);
          setPickerParent(res.parent && res.parent !== res.path ? res.parent : null);
          setRemoteDirs(res.directories || []);
        })
        .catch((err) => {
          if (cancelled) return;
          setPickerLoading(false);
          setRemoteDirs([]);
          setPickerError(err instanceof Error ? err.message : '无法读取该目录');
        });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeSheet, pickerPath]);

  if (!renderedSheet && activeExtReq) {
    const sessionTitle = activeHost?.chats.find(c => c.id === activeExtReq.sessionId)?.title || activeExtReq.sessionId;
    const title = typeof activeExtReq.payload.title === 'string' ? activeExtReq.payload.title : '扩展请求';
    const message = typeof activeExtReq.payload.message === 'string' ? activeExtReq.payload.message : '';
    const options = Array.isArray(activeExtReq.payload.options)
      ? activeExtReq.payload.options.map((x) => String(x))
      : [];
    const placeholder =
      typeof activeExtReq.payload.placeholder === 'string' ? activeExtReq.payload.placeholder : '请输入…';

    return (
      <div
        className="dsh-modal-backdrop absolute inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-3"
        style={{ background: 'rgba(16, 22, 36, 0.34)', backdropFilter: 'blur(4px)' }}
      >
        <fieldset disabled={activeExtReq.sending} aria-busy={Boolean(activeExtReq.sending)} className="min-w-0 dsh-modal-sheet dsh-composer rounded-t-[20px] sm:rounded-[20px] w-full max-w-md p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[14px] font-semibold truncate">{title}</span>
            <button
              type="button"
              onClick={() => void respondExtensionUi(activeExtReq, { cancelled: true })}
              className="w-7 h-7 rounded-full flex items-center justify-center pressable"
              style={{ background: 'var(--dsh-pill-bg)' }}
              aria-label="取消"
            >
              <X size={14} />
            </button>
          </div>
          <div className="text-[11.5px] dsh-text-ter truncate" aria-live="polite">
            {activeExtReq.sending ? '正在提交…' : sessionTitle}
          </div>
          {message && <div className="text-[12.5px] dsh-text-sec whitespace-pre-wrap">{message}</div>}

          {activeExtReq.kind === 'select' && (
            <div className="space-y-1.5 max-h-60 overflow-y-auto quiet-scroll">
              {options.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  onClick={() => void respondExtensionUi(activeExtReq, { value: opt })}
                  className="w-full text-left px-3 py-2 rounded-xl text-[13px] hover:bg-[var(--dsh-pill-bg)] border pressable"
                  style={{ borderColor: 'var(--dsh-border)' }}
                >
                  {opt}
                </button>
              ))}
            </div>
          )}

          {activeExtReq.kind === 'confirm' && (
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => void respondExtensionUi(activeExtReq, { confirmed: false })}
                className="px-3.5 py-1.5 rounded-full text-xs dsh-text-sec pressable"
                style={{ background: 'var(--dsh-pill-bg)' }}
              >
                拒绝
              </button>
              <button
                type="button"
                onClick={() => void respondExtensionUi(activeExtReq, { confirmed: true })}
                className="px-3.5 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold pressable"
              >
                确认
              </button>
            </div>
          )}

          {activeExtReq.kind === 'input' && (
            <div className="space-y-2.5">
              <input
                value={extDraft}
                onChange={(e) => setExtDraft(e.target.value)}
                placeholder={placeholder}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    void respondExtensionUi(activeExtReq, { value: extDraft });
                  }
                }}
                className="w-full rounded-xl px-3 py-2 text-[13px] focus:outline-none"
                style={{ background: 'var(--dsh-pill-bg)' }}
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => void respondExtensionUi(activeExtReq, { cancelled: true })}
                  className="px-3 py-1.5 rounded-full text-xs dsh-text-sec pressable"
                  style={{ background: 'var(--dsh-pill-bg)' }}
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void respondExtensionUi(activeExtReq, { value: extDraft })}
                  className="px-3.5 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold pressable"
                >
                  提交
                </button>
              </div>
            </div>
          )}

          {activeExtReq.kind === 'editor' && (
            <div className="space-y-2.5">
              <textarea
                value={extDraft}
                onChange={(e) => setExtDraft(e.target.value)}
                rows={6}
                className="w-full rounded-xl px-3 py-2 text-[12.5px] font-mono focus:outline-none resize-y"
                style={{ background: 'var(--dsh-pill-bg)' }}
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => void respondExtensionUi(activeExtReq, { cancelled: true })}
                  className="px-3 py-1.5 rounded-full text-xs dsh-text-sec pressable"
                  style={{ background: 'var(--dsh-pill-bg)' }}
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void respondExtensionUi(activeExtReq, { value: extDraft })}
                  className="px-3.5 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold pressable"
                >
                  提交
                </button>
              </div>
            </div>
          )}
        </fieldset>
      </div>
    );
  }

  if (!renderedSheet) return null;

  const close = () => {
    pairAttempt.current?.abort();
    setPairSas(null);
    setActiveSheet(null);
  };

  const backdropCls = `dsh-modal-backdrop ${closing ? 'is-closing' : ''}`;

  if (renderedSheet === 'mermaid') {
    return (
      <div
        onClick={(e) => e.target === e.currentTarget && close()}
        className={`${backdropCls} absolute inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4`}
        style={{ background: 'rgba(16, 22, 36, 0.42)', backdropFilter: 'blur(6px)' }}
      >
        <div className="dsh-modal-sheet dsh-composer rounded-[18px] w-full max-w-4xl max-h-[90%] flex flex-col overflow-hidden">
          <div className="px-3 h-10 dsh-hair-b flex items-center justify-between gap-2 shrink-0">
            <span className="text-xs font-mono font-semibold" style={{ color: 'var(--dsh-accent)' }}>mermaid · 图表预览</span>
            <div className="flex items-center gap-1">
              <button type="button" onClick={() => setMmdZoom((z) => Math.max(0.5, z - 0.2))} className="w-6 h-6 rounded-full text-sm pressable" style={{ background: 'var(--dsh-pill-bg)' }}>−</button>
              <span className="text-xs font-mono tabular w-10 text-center dsh-text-sec">{Math.round(mmdZoom * 100)}%</span>
              <button type="button" onClick={() => setMmdZoom((z) => Math.min(2.5, z + 0.2))} className="w-6 h-6 rounded-full text-sm pressable" style={{ background: 'var(--dsh-pill-bg)' }}>＋</button>
              <button type="button" onClick={() => setMmdZoom(1)} className="px-2 h-6 rounded-full text-[11px] dsh-text-sec pressable" style={{ background: 'var(--dsh-pill-bg)' }}>复位</button>
              <button type="button" onClick={close} className="w-6 h-6 rounded-full flex items-center justify-center ml-0.5 pressable" style={{ background: 'var(--dsh-pill-bg)' }}>
                <X size={13} />
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-auto quiet-scroll p-3.5 flex items-center justify-center" style={{ background: 'var(--dsh-code-bg)' }}>
            <div style={{ transform: `scale(${mmdZoom})` }} className="dsh-motion-transform origin-center" dangerouslySetInnerHTML={{ __html: mermaidModalSvg }} />
          </div>
        </div>
      </div>
    );
  }

  if (renderedSheet === 'features') {
    return (
      <div
        onClick={(e) => e.target === e.currentTarget && close()}
        className={`${backdropCls} absolute inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-3`}
        style={{ background: 'rgba(16, 22, 36, 0.34)', backdropFilter: 'blur(4px)' }}
      >
        <div className="dsh-modal-sheet dsh-composer rounded-t-[20px] sm:rounded-[20px] w-full max-w-md p-3.5 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-[14px] font-semibold">全部功能</span>
            <button type="button" onClick={close} className="w-7 h-7 rounded-full flex items-center justify-center pressable" style={{ background: 'var(--dsh-pill-bg)' }}>
              <X size={14} />
            </button>
          </div>
          <div className="grid grid-cols-2 gap-2 text-left text-xs">
            {[
              { label: '工作区文件树', desc: '浏览远端文件与预览', action: () => { setRightOpen(true); setRightView('detail'); setDetailTab('files'); close(); } },
              { label: 'Git 分支', desc: '查看与切换工作区分支', action: () => { setRightOpen(true); setRightView('detail'); setDetailTab('tree'); close(); } },
              { label: '添加主机目录', desc: '远端目录选择器', action: () => setActiveSheet('picker') },
              { label: '连接新主机', desc: '8 位滚动码 / 扫码', action: () => setActiveSheet('pair') }
            ].map((item) => (
              <button key={item.label} type="button" onClick={item.action} className="dsh-glass-card rounded-xl p-2.5 space-y-0.5 pressable text-left hover:bg-[var(--dsh-pill-bg)]">
                <div className="font-semibold">{item.label}</div>
                <div className="dsh-text-ter text-[11px]">{item.desc}</div>
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (renderedSheet === 'pair') {
    const startPair = async () => {
      if (pairBusy) return;
      if (!pairCode.trim()) {
        setPairError('请输入宿主机显示的 8 位配对码');
        return;
      }
      const attempt = new AbortController();
      pairAttempt.current?.abort();
      pairAttempt.current = attempt;
      setPairError(null);
      setPairBusy(true);
      try {
        const usedRelayUrl = relayAddress(native ? pairRelay : relayUrl);
        if (!usedRelayUrl) throw new Error('请输入有效的 Relay 地址，例如 https://pi.example.com');
        await pairHostWithShortCode({
          signal: attempt.signal,
          relayUrl: usedRelayUrl,
          code: pairCode,
          onSasReady: (sas) => {
            setPairBusy(false);
            setPairSas(sas);
          },
          onPaired: () => {
            if (native) setRelayUrl(usedRelayUrl);
            setPairBusy(false);
            close();
          },
          onError: (msg) => {
            setPairBusy(false);
            setPairSas(null);
            setPairError(msg || '连接中继失败，请检查网络后重试');
          }
        });
      } catch (err) {
        if (attempt.signal.aborted) return;
        setPairBusy(false);
        setPairError(err instanceof Error ? err.message : '配对码格式错误');
      }
    };

    return (
      <div
        onClick={(e) => e.target === e.currentTarget && close()}
        className={`${backdropCls} absolute inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-3`}
        style={{ background: 'rgba(16, 22, 36, 0.34)', backdropFilter: 'blur(4px)' }}
      >
        <div className="dsh-modal-sheet dsh-composer rounded-t-[20px] sm:rounded-[20px] w-full max-w-md p-3.5 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-[14px] font-semibold">连接新主机</span>
            <button type="button" onClick={close} className="w-7 h-7 rounded-full flex items-center justify-center pressable" style={{ background: 'var(--dsh-pill-bg)' }} aria-label="关闭">
              <X size={14} />
            </button>
          </div>
          {pairSas ? (
            <div key="sas" className="text-center space-y-2 py-2.5 dsh-tab-enter">
              <div className="text-xs dsh-text-sec">请在宿主机终端核对 4 位安全码并输入 y 批准：</div>
              <div className="text-3xl font-mono font-bold tracking-[0.26em]" style={{ color: 'var(--dsh-accent)' }}>
                {pairSas}
              </div>
              <div className="text-xs dsh-text-ter">等待宿主机批准…</div>
            </div>
          ) : (
            <div key="code" className="space-y-2 dsh-tab-enter">
              <div className="text-xs dsh-text-sec">
                在宿主机运行 <code className="dsh-inline-code whitespace-nowrap">pi-go pair</code>，输入一次性 8 位配对码即可绑定：
              </div>
              {native && (
                <label className="block space-y-1">
                  <span className="text-xs font-medium">自托管 Relay 地址</span>
                  <input
                    aria-label="自托管 Relay 地址"
                    type="url"
                    value={pairRelay}
                    disabled={pairBusy}
                    placeholder="https://pi.example.com"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={(e) => { setPairRelay(e.target.value); setPairError(null); }}
                    className="w-full rounded-xl px-3 py-2 text-sm font-mono focus:outline-none"
                    style={{ background: 'var(--dsh-pill-bg)' }}
                  />
                </label>
              )}
              <input
                aria-label="8 位配对码"
                disabled={pairBusy}
                value={pairCode}
                onChange={(e) => {
                  setPairCode(e.target.value.toUpperCase());
                  if (pairError) setPairError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void startPair();
                }}
                placeholder="例如 A7K9-M2QX"
                aria-invalid={pairError ? 'true' : 'false'}
                className="w-full rounded-xl px-3 py-2 text-center text-base font-mono tracking-widest focus:outline-none transition-colors"
                style={{
                  background: 'var(--dsh-pill-bg)',
                  boxShadow: pairError ? 'inset 0 0 0 1px color-mix(in srgb, var(--dsh-err) 45%, transparent)' : undefined
                }}
              />
              {pairError && (
                <div role="alert" className="text-[11.5px] leading-relaxed dsh-tab-enter" style={{ color: 'var(--dsh-err)' }}>
                  {pairError}
                </div>
              )}
              {!native && <div className="text-[11px] dsh-text-ter font-mono truncate" title={relayUrl}>中继：{relayUrl}</div>}
              <button
                type="button"
                onClick={() => void startPair()}
                disabled={pairBusy}
                className="w-full h-9 rounded-full dsh-accent-btn text-xs font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-70"
              >
                {pairBusy && <span className="dsh-spinner" aria-hidden="true" />}
                {pairBusy ? '正在连接中继…' : '连接并绑定宿主机'}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  const matchedExistingWs = hostWorkspaces.find((w) => workspacePathKey(w.path) === workspacePathKey(pickerPath)) ?? null;

  const createRemoteSubdir = async () => {
    const clean = newDirName.trim();
    if (!clean) return;
    setPickerBusy(true);
    try {
      const res = await liveTransport.rpc<{ path: string; name: string }>({
        method: 'directoryPicker.createDirectory',
        params: { parentPath: pickerPath, name: clean }
      });
      setCreatingDir(false);
      setNewDirName('');
      if (res.path) setPickerPath(res.path);
      showToast(`已新建目录「${res.name || clean}」`);
    } catch (err) {
      showToast(`新建目录失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setPickerBusy(false);
    }
  };

  return (
    <div
      onClick={(e) => e.target === e.currentTarget && close()}
      className={`${backdropCls} absolute inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-3`}
      style={{ background: 'rgba(16, 22, 36, 0.34)', backdropFilter: 'blur(4px)' }}
    >
      <div className="dsh-modal-sheet dsh-composer rounded-t-[20px] sm:rounded-[20px] w-full max-w-md p-3.5 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[14px] font-semibold truncate">浏览宿主机目录</div>
            <div className="text-[11px] dsh-text-ter truncate">
              {activeHost ? `主机：${activeHost.name}` : '选择一个目录注册为工作区'}
            </div>
          </div>
          <button
            type="button"
            onClick={close}
            className="w-7 h-7 rounded-full flex items-center justify-center pressable shrink-0"
            style={{ background: 'var(--dsh-pill-bg)' }}
          >
            <X size={14} />
          </button>
        </div>

        {/* Existing workspaces quick-select strip */}
        {hostWorkspaces.length > 0 && (
          <div className="space-y-1">
            <div className="text-[10.5px] dsh-text-ter">已添加的工作区（点击直接选用）</div>
            <div className="flex flex-wrap gap-1">
              {hostWorkspaces.map((w) => {
                const isSelected = workspacePathKey(w.path) === workspacePathKey(pickerPath);
                return (
                  <button
                    key={w.id}
                    type="button"
                    onClick={() => {
                      setBlankWsId(w.id);
                      close();
                      showToast(`已选中工作区「${w.name}」`);
                    }}
                    className="px-2.5 py-1 rounded-full text-[11.5px] font-medium pressable inline-flex items-center gap-1 max-w-full"
                    style={{
                      background: isSelected ? 'var(--dsh-active-row)' : 'var(--dsh-pill-bg)',
                      color: isSelected ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)'
                    }}
                    title={w.path}
                  >
                    <FolderSimple size={12} className="shrink-0" />
                    <span className="truncate max-w-[140px]">{w.name}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Path input + parent / mkdir controls */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={!pickerParent || pickerLoading}
            onClick={() => pickerParent && setPickerPath(pickerParent)}
            className="w-8 h-8 rounded-xl flex items-center justify-center pressable shrink-0 disabled:opacity-40"
            style={{ background: 'var(--dsh-pill-bg)' }}
            title={pickerParent ? `返回上级：${pickerParent}` : '已在根目录'}
            aria-label="返回上级目录"
          >
            <ArrowUp size={14} />
          </button>
          <input
            value={pickerPath}
            onChange={(e) => setPickerPath(e.target.value)}
            placeholder="/path/to/project"
            className="flex-1 min-w-0 rounded-xl px-3 py-2 text-xs font-mono focus:outline-none"
            style={{ background: 'var(--dsh-pill-bg)' }}
          />
          <button
            type="button"
            onClick={() => setCreatingDir((v) => !v)}
            className="w-8 h-8 rounded-xl flex items-center justify-center pressable shrink-0"
            style={{
              background: creatingDir ? 'var(--dsh-active-row)' : 'var(--dsh-pill-bg)',
              color: creatingDir ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)'
            }}
            title="在当前目录新建子文件夹"
            aria-label="新建子文件夹"
          >
            <FolderPlus size={15} />
          </button>
        </div>

        {/* Inline mkdir row */}
        {creatingDir && (
          <div className="flex items-center gap-1.5">
            <input
              value={newDirName}
              onChange={(e) => setNewDirName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void createRemoteSubdir();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setCreatingDir(false);
                }
              }}
              placeholder="输入新文件夹名称…"
              className="flex-1 min-w-0 rounded-xl px-3 py-1.5 text-xs focus:outline-none"
              style={{ background: 'var(--dsh-pill-bg)' }}
            />
            <button
              type="button"
              disabled={!newDirName.trim() || pickerBusy}
              onClick={() => void createRemoteSubdir()}
              className="px-3 py-1.5 rounded-full dsh-accent-btn text-xs font-medium disabled:opacity-50"
            >
              创建
            </button>
          </div>
        )}

        {/* Directory list */}
        <div
          className="rounded-xl p-1 max-h-48 overflow-y-auto quiet-scroll space-y-0.5"
          style={{ background: 'color-mix(in srgb, var(--dsh-pill-bg) 55%, transparent)' }}
        >
          {pickerLoading ? (
            <div className="py-5 text-center text-xs dsh-text-ter">正在读取宿主机目录…</div>
          ) : pickerError ? (
            <div className="py-4 px-2 text-center text-xs" style={{ color: 'var(--dsh-err)' }}>
              {pickerError}
            </div>
          ) : remoteDirs.length === 0 ? (
            <div className="py-5 text-center text-xs dsh-text-ter">该目录下没有子文件夹</div>
          ) : (
            remoteDirs.map((d) => {
              const alreadyAdded = hostWorkspaces.some((w) => workspacePathKey(w.path) === workspacePathKey(d.path));
              return (
                <button
                  key={d.path}
                  type="button"
                  onClick={() => setPickerPath(d.path)}
                  className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs font-mono hover:bg-[var(--dsh-pill-bg)] flex items-center justify-between gap-2 pressable"
                >
                  <span className="truncate flex items-center gap-1.5 min-w-0">
                    <FolderSimple size={13} className="shrink-0 dsh-text-ter" />
                    <span className="truncate">{d.name}</span>
                  </span>
                  {alreadyAdded && (
                    <span
                      className="px-1.5 py-0.5 rounded-full text-[10px] font-sans shrink-0"
                      style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                    >
                      已添加
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>

        {/* Optional custom display name when adding a brand new workspace */}
        {matchedExistingWs ? (
          <div
            className="px-2.5 py-1.5 rounded-xl text-[11.5px] flex items-center gap-1.5"
            style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
          >
            <Check size={13} weight="bold" className="shrink-0" />
            <span className="truncate">该目录已注册为工作区「{matchedExistingWs.name}」，不会重复添加</span>
          </div>
        ) : (
          <input
            value={pickerName}
            onChange={(e) => setPickerName(e.target.value)}
            placeholder={`显示名称（选填，默认：${workspaceName(pickerPath)}）`}
            className="w-full rounded-xl px-3 py-1.5 text-xs focus:outline-none"
            style={{ background: 'var(--dsh-pill-bg)' }}
          />
        )}

        <div className="flex justify-end gap-1.5">
          <button
            type="button"
            onClick={close}
            className="px-3 py-1.5 rounded-full text-xs dsh-text-sec pressable"
            style={{ background: 'var(--dsh-pill-bg)' }}
          >
            取消
          </button>
          <button
            type="button"
            disabled={!pickerPath.trim() || pickerBusy}
            onClick={async () => {
              if (matchedExistingWs) {
                setBlankWsId(matchedExistingWs.id);
                close();
                showToast(`已选中工作区「${matchedExistingWs.name}」`);
                return;
              }
              setPickerBusy(true);
              const fallbackName = workspaceName(pickerPath);
              await addWorkspaceToActiveHost(pickerName.trim() || fallbackName, pickerPath.trim());
              setPickerBusy(false);
            }}
            className="px-3.5 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold disabled:opacity-50"
          >
            {matchedExistingWs ? '选中此工作区' : '添加工作区'}
          </button>
        </div>
      </div>
    </div>
  );
}
