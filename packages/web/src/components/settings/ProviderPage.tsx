import { useAppFields } from '../../store/useAppFields';
import { Collapse } from '../ui/Collapse';
import React, { useCallback, useMemo, useState } from 'react';
import { CaretRight, Check, MagnifyingGlass } from '@phosphor-icons/react';
import {
  DEFAULT_REASONING_THINKING_LEVELS,
  type ProviderHeaderEntry,
  type PiProviderEntry,
  type PiModelEntry
} from '@pi-go/protocol';
import { useSettingsSave, type SettingsSaveListener } from '../settingsSave';
import { formatTokenLimit, parseTokenInput } from '../../lib/format';
import { HeadersEditor, maskHeaderVal } from './ProviderHeaders';
import { ModelPage, type TestState } from './ModelPage';

interface ProviderPageProps {
  activeProv: PiProviderEntry;
  activeModel?: PiModelEntry;
  addModel: boolean;
  onSaveState: SettingsSaveListener;
}

export function ProviderPage({ activeProv, activeModel, addModel, onSaveState }: ProviderPageProps) {
  const {
    providerSaving, defaultModelKey, setSettingsPage, togglePinModel, updateProviderConfig,
    testProvider, deleteCustomProvider, addCustomModel, showToast
  } = useAppFields(
    'providerSaving', 'defaultModelKey', 'setSettingsPage', 'togglePinModel',
    'updateProviderConfig', 'testProvider', 'deleteCustomProvider', 'addCustomModel', 'showToast'
  );
  const [modelQuery, setModelQuery] = useState('');
  const [editingAuth, setEditingAuth] = useState(false);
  const [editUrl, setEditUrl] = useState('');
  const [editKey, setEditKey] = useState('');
  const [editHeaders, setEditHeaders] = useState<ProviderHeaderEntry[]>([]);

  const [addingModel, setAddingModel] = useState(addModel);
  const [showAllModels, setShowAllModels] = useState(false);
  const [newModelId, setNewModelId] = useState('');
  const [newModelName, setNewModelName] = useState('');
  const [newModelCtx, setNewModelCtx] = useState('200K');
  const [newModelReasoning, setNewModelReasoning] = useState(true);
  const [newModelVision, setNewModelVision] = useState(true);
  const [providerTests, setProviderTests] = useState<Record<string, TestState>>({});
  const [modelTests, setModelTests] = useState<Record<string, TestState>>({});

  const runProviderTest = async (params: {
    providerId: string;
    api?: string;
    baseUrl?: string;
    apiKey?: string;
    headers?: ProviderHeaderEntry[];
  }) => {
    setProviderTests((m) => ({ ...m, [params.providerId]: { loading: true } }));
    const res = await testProvider(params);
    setProviderTests((m) => ({ ...m, [params.providerId]: { loading: false, result: res } }));
  };

  const runModelTest = async (providerId: string, modelId: string) => {
    const key = `${providerId}/${modelId}`;
    setModelTests((m) => ({ ...m, [key]: { loading: true } }));
    const res = await testProvider({
      providerId,
      modelId,
      ...(editingAuth
        ? {
            baseUrl: editUrl.trim(),
            apiKey: editKey || undefined,
            headers: editHeaders.filter((h) => h.key.trim())
          }
        : {})
    });
    setModelTests((m) => ({ ...m, [key]: { loading: false, result: res } }));
  };
  const providerAuthDirty = useMemo(() => {
    if (!editingAuth) return false;
    if (editUrl.trim() !== (activeProv.baseUrl || '').trim()) return true;
    if (editKey.trim().length > 0) return true;
    const normDraft = editHeaders
      .filter((h) => h.key.trim())
      .map((h) => ({ key: h.key.trim(), value: h.value }));
    const normSaved = activeProv.headers
      .filter((h) => h.key.trim())
      .map((h) => ({ key: h.key.trim(), value: h.value }));
    return JSON.stringify(normDraft) !== JSON.stringify(normSaved);
  }, [activeProv, editingAuth, editUrl, editKey, editHeaders]);

  const handleSaveProviderAuth = useCallback(async (): Promise<boolean> => {
    const saved = await updateProviderConfig(activeProv.id, {
      baseUrl: editUrl,
      apiKey: editKey,
      headers: editHeaders.filter((h) => h.key.trim())
    });
    if (!saved) return false;
    setEditKey('');
    setEditingAuth(false);
    return true;
  }, [activeProv, editUrl, editKey, editHeaders, updateProviderConfig]);

  const handleRevertProviderAuth = useCallback(() => {
    setEditUrl(activeProv.baseUrl);
    setEditKey('');
    setEditHeaders(activeProv.headers.map((h) => ({ ...h })));
  }, [activeProv]);

  useSettingsSave(activeModel ? undefined : onSaveState, {
    visible: editingAuth, dirty: providerAuthDirty, saving: providerSaving,
    onSave: handleSaveProviderAuth, onRevert: handleRevertProviderAuth
  });

  if (activeModel) {
    return (
      <ModelPage
        key={activeModel.id}
        activeProv={activeProv}
        activeModel={activeModel}
        mTest={modelTests[`${activeProv.id}/${activeModel.id}`]}
        runModelTest={runModelTest}
        onSaveState={onSaveState}
      />
    );
  }

  const mq = modelQuery.trim().toLowerCase();
  const filteredProvModels = (activeProv.models)
    .filter((m) => {
      if (!mq) return true;
      const hay = `${m.name} ${m.id} ${m.reasoning ? '推理 reasoning' : ''} ${m.vision ? '图片 视觉 vision image' : ''} ${m.video ? '视频 video' : ''} ${m.custom ? '自定义 custom' : ''}`.toLowerCase();
      return hay.includes(mq);
    })
    .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
  const visibleProvModels = mq || showAllModels ? filteredProvModels : filteredProvModels.slice(0, 50);

  return (
    <>
      <div>
        <div className="px-3 pb-1 flex items-center justify-between">
          <span className="text-[13px] font-medium dsh-text-sec">认证与连接</span>
          <span className="text-[11px] font-mono dsh-text-ter">{activeProv.custom ? '自定义 · models.json' : `Pi 内置 · ${activeProv.id}`}</span>
        </div>
        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          <div className="px-3 py-2 flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[14.5px] font-medium">{activeProv.name}</span>
                <span
                  className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                  style={{
                    background: activeProv.authType !== 'none' ? 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)' : 'var(--dsh-pill-bg)',
                    color: activeProv.authType !== 'none' ? 'var(--dsh-ok)' : 'var(--dsh-text-tertiary)'
                  }}
                >
                  {activeProv.authLabel}
                </span>
                {(activeProv.builtinHeaders?.length ?? 0) > 0 && (
                  <span
                    className="px-2 py-0.5 rounded-full text-[11px]"
                    style={{ background: 'color-mix(in srgb, var(--dsh-accent) 11%, transparent)', color: 'var(--dsh-accent)' }}
                  >
                    内置 {activeProv.builtinHeaders!.length} 个请求头
                  </span>
                )}
                {activeProv.headers.length > 0 && (
                  <span className="px-2 py-0.5 rounded-full text-[11px]" style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}>
                    自定义 {activeProv.headers.length} 个请求头
                  </span>
                )}
              </div>
              <div className="text-xs dsh-text-ter font-mono break-all">
                {activeProv.baseUrl || '(默认端点)'}
              </div>
              <div className="text-[11px] dsh-text-ter font-mono">协议：{activeProv.api}</div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {!editingAuth && activeProv.authType !== 'none' && (
                <button
                  type="button"
                  disabled={providerTests[activeProv.id]?.loading}
                  onClick={() => void runProviderTest({ providerId: activeProv.id })}
                  className="px-3 py-1.5 rounded-full text-xs font-medium pressable inline-flex items-center gap-1.5 disabled:opacity-60"
                  style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
                >
                  {providerTests[activeProv.id]?.loading ? <span className="quiet-arc" /> : null}
                  <span>{providerTests[activeProv.id]?.loading ? '测试中' : '测试密钥'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  if (!editingAuth) {
                    setEditUrl(activeProv.baseUrl);
                    setEditKey('');
                    setEditHeaders(activeProv.headers.map((h) => ({ ...h })));
                  }
                  setEditingAuth((v) => !v);
                }}
                className="px-2.5 py-1.5 rounded-full text-xs font-medium pressable shrink-0"
                style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-accent)' }}
              >
                {editingAuth ? '收起' : activeProv.authType !== 'none' ? '修改' : '配置密钥'}
              </button>
            </div>
          </div>

          {providerTests[activeProv.id]?.result && (
            <div
              className="px-3 py-2 dsh-hair-t flex items-center justify-between gap-2 text-xs dsh-tab-enter"
              style={{
                background: providerTests[activeProv.id]!.result!.ok
                  ? 'color-mix(in srgb, var(--dsh-ok) 10%, transparent)'
                  : 'color-mix(in srgb, var(--dsh-err) 10%, transparent)',
                color: providerTests[activeProv.id]!.result!.ok ? 'var(--dsh-ok)' : 'var(--dsh-err)'
              }}
            >
              <span className="truncate font-medium">
                {providerTests[activeProv.id]!.result!.ok ? '✓ ' : '✕ '}
                {providerTests[activeProv.id]!.result!.message}
              </span>
              <span className="font-mono text-[11px] tabular opacity-80 shrink-0">
                {providerTests[activeProv.id]!.result!.latencyMs}ms
              </span>
            </div>
          )}

          {!editingAuth && (activeProv.builtinHeaders?.length ?? 0) > 0 && (
            <div className="px-3 py-1.5 dsh-hair-t space-y-1">
              <div className="text-[11px] font-medium dsh-text-ter">Pi 内置默认请求头（自动附带）</div>
              {activeProv.builtinHeaders!.map((h, i) => {
                const overridden = activeProv.headers.some((u) => u.key.trim().toLowerCase() === h.key.toLowerCase());
                return (
                  <div key={i} className={`flex items-center justify-between gap-2 text-xs font-mono ${overridden ? 'opacity-50 line-through' : ''}`}>
                    <span className="dsh-text-sec truncate">{h.key}</span>
                    <span className="dsh-text-ter truncate">{maskHeaderVal(h.key, h.value)}</span>
                  </div>
                );
              })}
            </div>
          )}

          {!editingAuth && activeProv.headers.length > 0 && (
            <div className="px-3 py-1.5 dsh-hair-t space-y-1">
              <div className="text-[11px] font-medium dsh-text-ter">自定义 / 覆盖请求头（models.json headers）</div>
              {activeProv.headers.map((h, i) => (
                <div key={i} className="flex items-center justify-between gap-2 text-xs font-mono">
                  <span className="dsh-text-sec truncate">{h.key}</span>
                  <span className="dsh-text-ter truncate">{maskHeaderVal(h.key, h.value)}</span>
                </div>
              ))}
            </div>
          )}

          <Collapse open={editingAuth}>
            <div className="px-3 py-2 dsh-hair-t space-y-2" style={{ background: 'color-mix(in srgb, var(--dsh-accent) 4%, transparent)' }}>
              <input value={editUrl} onChange={(e) => setEditUrl(e.target.value)} placeholder="Base URL" aria-label="Base URL" className="w-full rounded-xl px-3 py-2 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
              {!activeProv.custom && (
                <p className="dsh-text-ter text-[11px]">清空 Base URL 并保存，可恢复各模型的内置地址。</p>
              )}
              <input type="password" value={editKey} onChange={(e) => setEditKey(e.target.value)} placeholder="输入 API Key（留空保持原密钥）" className="w-full rounded-xl px-3 py-2 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
              {(activeProv.builtinHeaders?.length ?? 0) > 0 && (
                <div className="rounded-xl p-2.5 space-y-1.5" style={{ background: 'var(--dsh-pill-bg)' }}>
                  <div className="text-[11px] dsh-text-ter">Pi 内置默认请求头（未覆盖时自动生效）</div>
                  {activeProv.builtinHeaders!.map((h, i) => {
                    const alreadyAdded = editHeaders.some((u) => u.key.trim().toLowerCase() === h.key.toLowerCase());
                    return (
                      <div key={i} className="flex items-center justify-between gap-2 text-[11.5px] font-mono">
                        <span className="truncate dsh-text-sec">{h.key}: <span className="dsh-text-ter">{h.value}</span></span>
                        <button
                          type="button"
                          disabled={alreadyAdded}
                          onClick={() => setEditHeaders([...editHeaders, { key: h.key, value: h.value }])}
                          className="px-2 py-0.5 rounded-full text-[10.5px] font-sans font-medium shrink-0 pressable disabled:opacity-45"
                          style={{ background: 'var(--dsh-glass-bg)', color: 'var(--dsh-accent)' }}
                        >
                          {alreadyAdded ? '已覆盖' : '覆盖'}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
              <HeadersEditor rows={editHeaders} onChange={setEditHeaders} />
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={providerTests[activeProv.id]?.loading}
                  onClick={() =>
                    void runProviderTest({
                      providerId: activeProv.id,
                      baseUrl: editUrl.trim(),
                      apiKey: editKey || undefined,
                      headers: editHeaders.filter((h) => h.key.trim())
                    })
                  }
                  className="px-2.5 py-1.5 rounded-full text-xs font-medium pressable inline-flex items-center gap-1.5 disabled:opacity-60"
                  style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-accent)' }}
                >
                  {providerTests[activeProv.id]?.loading ? <span className="quiet-arc" /> : null}
                  <span>{providerTests[activeProv.id]?.loading ? '测试中…' : '测试密钥'}</span>
                </button>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      handleRevertProviderAuth();
                      setEditingAuth(false);
                    }}
                    className="px-2.5 py-1.5 rounded-full text-xs dsh-text-sec pressable"
                    style={{ background: 'var(--dsh-pill-bg)' }}
                  >
                    取消
                  </button>
                </div>
              </div>
            </div>
          </Collapse>
        </div>
      </div>

      <div className="space-y-2">
        <div className="px-3 flex items-center justify-between">
          <span className="text-[13px] font-medium dsh-text-sec">模型列表（勾选加入主页快捷切换）</span>
          <span className="text-xs dsh-text-ter">
            {mq ? `匹配 ${filteredProvModels.length} / ${activeProv.models.length}` : `共 ${activeProv.models.length} 个`}
          </span>
        </div>

        <div>
          <div className="flex items-center gap-2">
            <div className="flex-1 min-w-0 flex items-center gap-1.5 px-3 h-9 rounded-full dsh-glass-card">
              <MagnifyingGlass size={16} className="dsh-text-ter shrink-0" />
              <input
                type="text"
                value={modelQuery}
                onChange={(e) => setModelQuery(e.target.value)}
                placeholder={`搜索 ${activeProv.name} 模型（名称、ID、推理/视觉）…`}
                className="w-full bg-transparent text-[14px] focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
              />
              {modelQuery && (
                <button type="button" onClick={() => setModelQuery('')} className="dsh-text-ter text-xs">
                  ✕
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => setAddingModel((v) => !v)}
              className="h-9 px-3 rounded-full dsh-glass-card text-xs font-semibold shrink-0 pressable"
              style={{ color: 'var(--dsh-accent)' }}
            >
              {addingModel ? '收起' : '＋ 添加模型'}
            </button>
          </div>

          <Collapse open={addingModel}>
            <div className="pt-2">
              <div className="dsh-glass-card rounded-[14px] p-3 space-y-2">
                <div className="text-xs font-semibold">向「{activeProv.name}」添加自定义模型</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  <input value={newModelId} onChange={(e) => setNewModelId(e.target.value)} placeholder="Model ID（如 claude-sonnet-4-5）" className="rounded-xl px-3 py-2 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
                  <input value={newModelName} onChange={(e) => setNewModelName(e.target.value)} placeholder="显示名称（选填）" className="rounded-xl px-3 py-2 text-xs focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <label className="flex items-center gap-1.5">
                    <span className="dsh-text-sec">上下文</span>
                    <input placeholder="200K" value={newModelCtx} onChange={(e) => setNewModelCtx(e.target.value)} className="w-20 rounded-lg px-2 py-1 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input type="checkbox" checked={newModelReasoning} onChange={(e) => setNewModelReasoning(e.target.checked)} />
                    <span>支持推理</span>
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input type="checkbox" checked={newModelVision} onChange={(e) => setNewModelVision(e.target.checked)} />
                    <span>支持视觉</span>
                  </label>
                </div>
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setAddingModel(false)} className="px-2.5 py-1.5 rounded-full text-xs dsh-text-sec pressable" style={{ background: 'var(--dsh-pill-bg)' }}>取消</button>
                  <button
                    type="button"
                    onClick={async () => {
                      if (!newModelId.trim()) {
                        showToast('请填写 Model ID');
                        return;
                      }
                      const contextWindow = parseTokenInput(newModelCtx);
                      if (!contextWindow) {
                        showToast('上下文窗口格式无效，请填写如 128K、200K、1M 或正整数');
                        return;
                      }
                      const name = newModelName.trim() || newModelId.trim();
                      const saved = await addCustomModel(activeProv.id, {
                        id: newModelId.trim(),
                        name,
                        shortName: name.slice(0, 16),
                        contextWindow,
                        reasoning: newModelReasoning,
                        thinkingLevels: newModelReasoning ? [...DEFAULT_REASONING_THINKING_LEVELS] : ['off'],
                        vision: newModelVision
                      });
                      if (!saved) return;
                      setNewModelId('');
                      setNewModelName('');
                      setAddingModel(false);
                      setModelQuery('');
                    }}
                    className="px-3 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold"
                  >
                    添加并勾选
                  </button>
                </div>
              </div>
            </div>
          </Collapse>
        </div>

        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          {visibleProvModels.map((m, idx) => {
            const key = `${activeProv.id}/${m.id}`;
            const isDef = key === defaultModelKey;
            const configured = activeProv.authType !== 'none';
            const ctxLabel = formatTokenLimit(m.contextWindow);
            const mTest = modelTests[key];
            return (
              <React.Fragment key={m.id}>
                {idx > 0 && <div className="dsh-settings-divider" />}
                <div className={`px-3 py-2 flex items-center gap-2 transition-colors hover:bg-[var(--dsh-pill-bg)] ${!configured ? 'opacity-65' : ''}`}>
                  <button
                    type="button"
                    onClick={() => togglePinModel(activeProv.id, m.id)}
                    className="w-6 h-6 rounded-full flex items-center justify-center shrink-0 pressable"
                    title={m.pinned ? '取消主页快捷勾选' : '勾选加入主页快捷切换'}
                    aria-label={`勾选 ${m.name}`}
                  >
                    <span
                      className="w-5 h-5 rounded-full flex items-center justify-center transition-colors"
                      style={{
                        background: m.pinned && configured ? 'var(--dsh-accent)' : 'transparent',
                        border: `1.8px solid ${m.pinned && configured ? 'var(--dsh-accent)' : 'var(--dsh-text-tertiary)'}`,
                        color: '#fff'
                      }}
                    >
                      {m.pinned && configured && <Check size={11} weight="bold" className="dsh-check-pop" />}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setSettingsPage('model-detail', activeProv.id, m.id)}
                    className="flex-1 min-w-0 flex items-center justify-between gap-1.5 text-left pressable"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[14px] font-medium truncate">{m.name}</span>
                        {m.custom && (
                          <span className="px-1.5 py-0.5 rounded-md text-[10px] shrink-0" style={{ background: 'var(--dsh-pill-bg)' }}>
                            自定义
                          </span>
                        )}
                        {isDef && (
                          <span
                            className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold shrink-0 dsh-check-pop"
                            style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                          >
                            默认
                          </span>
                        )}
                      </div>
                      <div className="text-[11.5px] dsh-text-ter font-mono truncate mt-0.5">
                        {m.id}
                        {ctxLabel ? ` · ${ctxLabel}` : ''}
                        {m.maxTokens ? ` · 输出 ${formatTokenLimit(m.maxTokens)}` : ''}
                        {m.reasoning ? ' · 推理' : ''}
                        {m.vision ? ' · 图片' : ''}
                        {m.video ? ' · 视频' : ''}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {mTest?.result && (
                        <span
                          className="px-2 py-0.5 rounded-full text-[10.5px] font-medium tabular"
                          style={{
                            background: mTest.result.ok
                              ? 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)'
                              : 'color-mix(in srgb, var(--dsh-err) 12%, transparent)',
                            color: mTest.result.ok ? 'var(--dsh-ok)' : 'var(--dsh-err)'
                          }}
                        >
                          {mTest.result.ok ? `✓ ${mTest.result.latencyMs}ms` : '✕ 不可用'}
                        </span>
                      )}
                      <CaretRight size={15} className="dsh-text-ter" />
                    </div>
                  </button>
                </div>
              </React.Fragment>
            );
          })}

          {!mq && !showAllModels && filteredProvModels.length > 50 && (
            <>
              <div className="dsh-settings-divider" />
              <button
                type="button"
                onClick={() => setShowAllModels(true)}
                className="w-full h-9 text-xs font-medium hover:bg-[var(--dsh-pill-bg)] pressable"
                style={{ color: 'var(--dsh-accent)' }}
              >
                展开全部 {filteredProvModels.length} 个模型
              </button>
            </>
          )}

          {filteredProvModels.length === 0 && (
            <div className="px-3 py-4 text-center space-y-2 text-xs dsh-text-ter">
              <div>{mq ? `未找到匹配「${modelQuery.trim()}」的模型` : '该供应商下还没有模型'}</div>
              {mq && (
                <button
                  type="button"
                  onClick={() => {
                    setNewModelId(modelQuery.trim());
                    setAddingModel(true);
                  }}
                  className="px-3 py-1.5 rounded-full font-medium pressable"
                  style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                >
                  ＋ 将「{modelQuery.trim()}」添加为自定义模型
                </button>
              )}
            </div>
          )}

        </div>
      </div>

      {activeProv.custom && (
        <button
          type="button"
          onClick={() => deleteCustomProvider(activeProv.id)}
          className="w-full h-9 rounded-full text-xs font-medium pressable"
          style={{ background: 'color-mix(in srgb, var(--dsh-err) 11%, transparent)', color: 'var(--dsh-err)' }}
        >
          删除自定义供应商「{activeProv.name}」
        </button>
      )}
    </>
  );
}
