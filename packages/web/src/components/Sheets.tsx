import React, { useEffect, useState } from 'react';
import { X } from '@phosphor-icons/react';
import { useShallow } from 'zustand/react/shallow';
import { liveTransport, useAppStore } from '../store/useAppStore';

export function Sheets() {
  const {
    activeSheet,
    mermaidModalSvg,
    relayUrl,
    prefillPairCode,
    motionLevel,
    pendingUiRequests,
    setActiveSheet,
    setRightOpen,
    setRightView,
    setDetailTab,
    addWorkspaceToActiveHost,
    pairHostWithShortCode,
    clearPrefillPairCode,
    respondExtensionUi
  } = useAppStore(
    useShallow((s) => ({
      activeSheet: s.activeSheet,
      mermaidModalSvg: s.mermaidModalSvg,
      relayUrl: s.relayUrl,
      prefillPairCode: s.prefillPairCode,
      motionLevel: s.motionLevel,
      pendingUiRequests: s.pendingUiRequests,
      setActiveSheet: s.setActiveSheet,
      setRightOpen: s.setRightOpen,
      setRightView: s.setRightView,
      setDetailTab: s.setDetailTab,
      addWorkspaceToActiveHost: s.addWorkspaceToActiveHost,
      pairHostWithShortCode: s.pairHostWithShortCode,
      clearPrefillPairCode: s.clearPrefillPairCode,
      respondExtensionUi: s.respondExtensionUi
    }))
  );

  const [pairCode, setPairCode] = useState('');
  const [pairSas, setPairSas] = useState<string | null>(null);
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [pickerPath, setPickerPath] = useState('/workspace');
  const [remoteDirs, setRemoteDirs] = useState<Array<{ name: string; path: string }>>([]);
  const [mmdZoom, setMmdZoom] = useState(1.1);
  const [renderedSheet, setRenderedSheet] = useState(activeSheet);
  const [closing, setClosing] = useState(false);
  const [extDraft, setExtDraft] = useState('');

  const activeExtReq = pendingUiRequests[0] ?? null;
  useEffect(() => {
    if (!activeExtReq) return;
    if (activeExtReq.kind === 'editor') {
      setExtDraft(typeof activeExtReq.payload.prefill === 'string' ? activeExtReq.payload.prefill : '');
    } else if (activeExtReq.kind === 'input') {
      setExtDraft('');
    }
  }, [activeExtReq?.requestId]);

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
    if (activeSheet !== 'pair') {
      setPairBusy(false);
      setPairError(null);
    }
  }, [activeSheet]);

  // Safety net: relay never answered the lookup
  useEffect(() => {
    if (!pairBusy) return;
    const timer = window.setTimeout(() => {
      setPairBusy(false);
      setPairError('连接超时：中继没有响应，请确认配对码未过期、Relay 地址可达');
    }, 20000);
    return () => window.clearTimeout(timer);
  }, [pairBusy]);

  useEffect(() => {
    if (!activeSheet && !activeExtReq) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (activeExtReq && !activeSheet) {
          void respondExtensionUi(activeExtReq.requestId, { cancelled: true });
          return;
        }
        setPairSas(null);
        setActiveSheet(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeSheet, setActiveSheet, activeExtReq?.requestId, respondExtensionUi]);

  useEffect(() => {
    if (activeSheet !== 'picker' || !liveTransport.isConnected) return;
    void liveTransport
      .rpc<{ path: string; directories: Array<{ name: string; path: string }> }>({
        method: 'directoryPicker.list',
        params: { path: pickerPath }
      })
      .then((res) => {
        if (res.path) setPickerPath(res.path);
        setRemoteDirs(res.directories || []);
      })
      .catch(() => setRemoteDirs([]));
  }, [activeSheet, pickerPath]);

  if (!renderedSheet && activeExtReq) {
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
        <div className="dsh-modal-sheet dsh-composer rounded-t-[20px] sm:rounded-[20px] w-full max-w-md p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[14px] font-semibold truncate">{title}</span>
            <button
              type="button"
              onClick={() => void respondExtensionUi(activeExtReq.requestId, { cancelled: true })}
              className="w-7 h-7 rounded-full flex items-center justify-center pressable"
              style={{ background: 'var(--dsh-pill-bg)' }}
              aria-label="取消"
            >
              <X size={14} />
            </button>
          </div>
          {message && <div className="text-[12.5px] dsh-text-sec whitespace-pre-wrap">{message}</div>}

          {activeExtReq.kind === 'select' && (
            <div className="space-y-1.5 max-h-60 overflow-y-auto quiet-scroll">
              {options.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  onClick={() => void respondExtensionUi(activeExtReq.requestId, { value: opt })}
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
                onClick={() => void respondExtensionUi(activeExtReq.requestId, { confirmed: false })}
                className="px-3.5 py-1.5 rounded-full text-xs dsh-text-sec pressable"
                style={{ background: 'var(--dsh-pill-bg)' }}
              >
                拒绝
              </button>
              <button
                type="button"
                onClick={() => void respondExtensionUi(activeExtReq.requestId, { confirmed: true })}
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
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void respondExtensionUi(activeExtReq.requestId, { value: extDraft });
                  }
                }}
                className="w-full rounded-xl px-3 py-2 text-[13px] focus:outline-none"
                style={{ background: 'var(--dsh-pill-bg)' }}
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => void respondExtensionUi(activeExtReq.requestId, { cancelled: true })}
                  className="px-3 py-1.5 rounded-full text-xs dsh-text-sec pressable"
                  style={{ background: 'var(--dsh-pill-bg)' }}
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void respondExtensionUi(activeExtReq.requestId, { value: extDraft })}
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
                  onClick={() => void respondExtensionUi(activeExtReq.requestId, { cancelled: true })}
                  className="px-3 py-1.5 rounded-full text-xs dsh-text-sec pressable"
                  style={{ background: 'var(--dsh-pill-bg)' }}
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void respondExtensionUi(activeExtReq.requestId, { value: extDraft })}
                  className="px-3.5 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold pressable"
                >
                  提交
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (!renderedSheet) return null;

  const close = () => {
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
      setPairError(null);
      setPairBusy(true);
      try {
        const usedRelayUrl = relayUrl.trim().replace(/\/+$/, '');
        await pairHostWithShortCode({
          relayUrl: usedRelayUrl,
          code: pairCode,
          onSasReady: (sas) => {
            setPairBusy(false);
            setPairSas(sas);
          },
          onPaired: () => {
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
              <input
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
              <div className="text-[11px] dsh-text-ter font-mono truncate" title={relayUrl}>中继：{relayUrl}</div>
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

  return (
    <div
      onClick={(e) => e.target === e.currentTarget && close()}
      className={`${backdropCls} absolute inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-3`}
      style={{ background: 'rgba(16, 22, 36, 0.34)', backdropFilter: 'blur(4px)' }}
    >
      <div className="dsh-modal-sheet dsh-composer rounded-t-[20px] sm:rounded-[20px] w-full max-w-md p-3.5 space-y-2.5">
        <div className="flex items-center justify-between">
          <span className="text-[14px] font-semibold">选择宿主机工作区目录</span>
          <button type="button" onClick={close} className="w-7 h-7 rounded-full flex items-center justify-center pressable" style={{ background: 'var(--dsh-pill-bg)' }}>
            <X size={14} />
          </button>
        </div>
        <input
          value={pickerPath}
          onChange={(e) => setPickerPath(e.target.value)}
          className="w-full rounded-xl px-3 py-2 text-xs font-mono focus:outline-none"
          style={{ background: 'var(--dsh-pill-bg)' }}
        />
        {remoteDirs.length > 0 && (
          <div className="max-h-44 overflow-y-auto quiet-scroll space-y-0.5">
            {remoteDirs.map((d) => (
              <button
                key={d.path}
                type="button"
                onClick={() => setPickerPath(d.path)}
                className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs font-mono hover:bg-[var(--dsh-pill-bg)] truncate pressable"
              >
                📁 {d.name}
              </button>
            ))}
          </div>
        )}
        <div className="flex justify-end gap-1.5">
          <button type="button" onClick={close} className="px-3 py-1.5 rounded-full text-xs dsh-text-sec pressable" style={{ background: 'var(--dsh-pill-bg)' }}>取消</button>
          <button
            type="button"
            onClick={() => {
              const name = pickerPath.split('/').filter(Boolean).pop() || pickerPath;
              addWorkspaceToActiveHost(name, pickerPath);
            }}
            className="px-3 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold"
          >
            设为工作区
          </button>
        </div>
      </div>
    </div>
  );
}
