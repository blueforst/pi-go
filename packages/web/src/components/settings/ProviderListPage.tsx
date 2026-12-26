import { useAppFields, useHostInfo } from '../../store/useAppFields';
import { Collapse } from '../ui/Collapse';
import React, { useState } from 'react';
import { CaretRight, MagnifyingGlass, Sparkle } from '@phosphor-icons/react';
import { type ProviderHeaderEntry } from '@pi-go/protocol';
import { usePinnedModels } from './selectors';
import { HeadersEditor } from './ProviderHeaders';

export function ProviderListPage({ providerQuery, setProviderQuery, openProvider }: {
  providerQuery: string;
  setProviderQuery: (query: string) => void;
  openProvider: (id: string, addModel?: boolean) => void;
}) {
  const {
    providers, providerWarnings, defaultModelKey, setDefaultModel, addCustomProvider,
    setActiveSheet, showToast
  } = useAppFields(
    'providers', 'providerWarnings', 'defaultModelKey', 'setDefaultModel', 'addCustomProvider',
    'setActiveSheet', 'showToast'
  );
  const host = useHostInfo();
  const pinnedModels = usePinnedModels();
  const [addingProvider, setAddingProvider] = useState(false);
  const [newProvName, setNewProvName] = useState('');
  const [newProvId, setNewProvId] = useState('');
  const [newProvApi, setNewProvApi] = useState('openai-completions');
  const [newProvUrl, setNewProvUrl] = useState('');
  const [newProvKey, setNewProvKey] = useState('');
  const [newProvHeaders, setNewProvHeaders] = useState<ProviderHeaderEntry[]>([]);
  // Configured providers ALWAYS sorted to top
  const pq = providerQuery.trim().toLowerCase();
  const matchedProvs = providers.filter(
    (p) => !pq || `${p.name} ${p.id} ${p.api} ${p.baseUrl} ${p.custom ? '自定义 custom' : '内置 builtin'}`.toLowerCase().includes(pq)
  );
  const configuredProvs = matchedProvs
    .filter((p) => p.authType !== 'none')
    .sort((a, b) => Number(b.models.some((m) => m.pinned)) - Number(a.models.some((m) => m.pinned)));
  const unconfiguredProvs = matchedProvs.filter((p) => p.authType === 'none');

  const renderProviderRow = (prov: (typeof providers)[number], idx: number) => {
    const configured = prov.authType !== 'none';
    const pinnedCnt = prov.models.filter((m) => m.pinned && configured).length;
    const mono = prov.name
      .replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '')
      .slice(0, 2)
      .toUpperCase();
    const shortStatus =
      prov.authType === 'oauth'
        ? 'OAuth'
        : prov.authType === 'env'
          ? 'ENV'
          : configured
            ? '已配置'
            : '未配置';

    return (
      <React.Fragment key={prov.id}>
        {idx > 0 && <div className="dsh-settings-divider" />}
        <button
          type="button"
          onClick={() => openProvider(prov.id)}
          className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left pressable dsh-row"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <span
              className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 text-[11px] font-bold font-mono tracking-tight"
              style={{
                background: configured ? 'color-mix(in srgb, var(--dsh-accent) 13%, transparent)' : 'var(--dsh-pill-bg)',
                color: configured ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)'
              }}
            >
              {mono || 'PI'}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[14.5px] font-medium truncate">{prov.name}</span>
                {prov.custom && (
                  <span
                    className="px-1.5 py-0.5 rounded-md text-[10px] font-medium shrink-0"
                    style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
                  >
                    自定义
                  </span>
                )}
              </div>
              <div className="text-[12px] dsh-text-ter truncate mt-0.5 flex items-center gap-1.5">
                <span className="font-mono shrink-0">{prov.models.length} 个模型</span>
                {pinnedCnt > 0 && (
                  <span className="shrink-0 font-medium" style={{ color: 'var(--dsh-accent)' }}>
                    · 已勾 {pinnedCnt}
                  </span>
                )}
                <span className="font-mono truncate opacity-75">· {prov.id}</span>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span
              className="px-2 py-0.5 rounded-full text-[11px] font-medium"
              style={{
                background: configured ? 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)' : 'var(--dsh-pill-bg)',
                color: configured ? 'var(--dsh-ok)' : 'var(--dsh-text-tertiary)'
              }}
            >
              {shortStatus}
            </span>
            <CaretRight size={15} className="dsh-text-ter" />
          </div>
        </button>
      </React.Fragment>
    );
  };

  return (
    <>
      {providerWarnings.length > 0 && (
        <div role="alert" className="dsh-glass-card rounded-[16px] px-3 py-2.5 text-xs leading-relaxed">
          <div className="font-semibold">部分 Pi 配置无法读取</div>
          {providerWarnings.map(message => <div key={message}>{message}</div>)}
        </div>
      )}
      <div>
        <div className="flex items-center gap-2">
          <div className="flex-1 min-w-0 flex items-center gap-1.5 px-3 h-9 rounded-full dsh-glass-card">
            <MagnifyingGlass size={16} className="dsh-text-ter shrink-0" />
            <input
              type="text"
              value={providerQuery}
              onChange={(e) => setProviderQuery(e.target.value)}
              placeholder={providers.length > 0 ? `搜索 ${providers.length} 个供应商（名称、ID、协议）…` : '搜索供应商…'}
              className="w-full bg-transparent text-[14px] focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
            />
            {providerQuery && (
              <button type="button" onClick={() => setProviderQuery('')} className="dsh-text-ter text-xs">
                ✕
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => setAddingProvider((v) => !v)}
            className="h-9 px-3 rounded-full dsh-glass-card text-xs font-semibold shrink-0 pressable"
            style={{ color: 'var(--dsh-accent)' }}
          >
            {addingProvider ? '收起' : '＋ 自定义'}
          </button>
        </div>

        <Collapse open={addingProvider}>
          <div className="pt-2">
            <div className="dsh-glass-card rounded-[14px] p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold">添加自定义供应商</span>
                <span className="text-[11px] font-mono dsh-text-ter">~/.pi/agent/models.json</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                <input value={newProvName} onChange={(e) => setNewProvName(e.target.value)} placeholder="显示名称（如 My Proxy）" className="rounded-xl px-3 py-2 text-xs focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
                <input value={newProvId} onChange={(e) => setNewProvId(e.target.value)} placeholder="Provider ID（如 my-proxy）" className="rounded-xl px-3 py-2 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                <select value={newProvApi} onChange={(e) => setNewProvApi(e.target.value)} className="rounded-xl px-3 py-2 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }}>
                  <option value="openai-completions">openai-completions</option>
                  <option value="openai-responses">openai-responses</option>
                  <option value="anthropic-messages">anthropic-messages</option>
                </select>
                <input value={newProvUrl} onChange={(e) => setNewProvUrl(e.target.value)} placeholder="Base URL（https://.../v1）" className="rounded-xl px-3 py-2 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
              </div>
              <input type="password" value={newProvKey} onChange={(e) => setNewProvKey(e.target.value)} placeholder="API Key（可选）" className="w-full rounded-xl px-3 py-2 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
              <HeadersEditor rows={newProvHeaders} onChange={setNewProvHeaders} />
              <div className="flex justify-end gap-2 pt-1">
                <button type="button" onClick={() => setAddingProvider(false)} className="px-2.5 py-1.5 rounded-full text-xs dsh-text-sec pressable" style={{ background: 'var(--dsh-pill-bg)' }}>取消</button>
                <button
                  type="button"
                  onClick={async () => {
                    if (!newProvName.trim() || !newProvUrl.trim()) {
                      showToast('请至少填写名称和 Base URL');
                      return;
                    }
                    const id = await addCustomProvider({
                      name: newProvName,
                      id: newProvId,
                      api: newProvApi,
                      baseUrl: newProvUrl,
                      apiKey: newProvKey,
                      headers: newProvHeaders.filter((h) => h.key.trim())
                    });
                    if (!id) return;
                    setAddingProvider(false);
                    setNewProvName('');
                    setNewProvId('');
                    setNewProvUrl('');
                    setNewProvKey('');
                    setNewProvHeaders([]);
                    openProvider(id, true);
                  }}
                  className="px-3 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold"
                >
                  创建并进入
                </button>
              </div>
            </div>
          </div>
        </Collapse>
      </div>

      {!pq && pinnedModels.length > 0 && (
        <div className="dsh-glass-card rounded-[14px] p-3 space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold">主页快捷切换（{pinnedModels.length} 个）</span>
            <span className="text-[11px] dsh-text-ter">点击设为默认</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {pinnedModels.map((m) => {
              const isDef = m.key === defaultModelKey;
              return (
                <button
                  key={m.key}
                  type="button"
                  onClick={() => setDefaultModel(m.key)}
                  className="px-2.5 py-1 rounded-full text-xs font-medium pressable"
                  style={{
                    background: isDef ? 'var(--dsh-active-row)' : 'var(--dsh-pill-bg)',
                    color: isDef ? 'var(--dsh-accent)' : 'var(--dsh-text)'
                  }}
                >
                  {isDef ? '★ ' : '✦ '}
                  {m.short}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {configuredProvs.length > 0 && (
        <div>
          <div className="px-3 pb-1 flex items-center justify-between">
            <span className="text-[13px] font-medium dsh-text-sec">已配置供应商</span>
            <span className="text-xs dsh-text-ter">{configuredProvs.length} 个</span>
          </div>
          <div className="dsh-glass-card rounded-[14px] overflow-hidden">
            {configuredProvs.map(renderProviderRow)}
          </div>
        </div>
      )}

      {unconfiguredProvs.length > 0 && (
        <div>
          <div className="px-3 pb-1 flex items-center justify-between">
            <span className="text-[13px] font-medium dsh-text-sec">Pi 内置供应商</span>
            <span className="text-xs dsh-text-ter">{unconfiguredProvs.length} 个</span>
          </div>
          <div className="dsh-glass-card rounded-[14px] overflow-hidden">
            {unconfiguredProvs.map(renderProviderRow)}
          </div>
        </div>
      )}

      {matchedProvs.length === 0 && (
        providers.length === 0 ? (
          <div className="dsh-glass-card rounded-[14px] px-5 py-7 text-center space-y-3">
            <div
              className="w-10 h-10 mx-auto rounded-xl flex items-center justify-center"
              style={{ background: 'color-mix(in srgb, var(--dsh-accent) 12%, transparent)', color: 'var(--dsh-accent)' }}
            >
              <Sparkle size={19} />
            </div>
            <div className="space-y-1">
              <div className="text-[13.5px] font-semibold">还没有可用的供应商</div>
              <div className="text-xs dsh-text-ter leading-relaxed [text-wrap:balance]">
                连接宿主机后会同步 Pi 内置的全部供应商与模型，也可以先添加一个自定义的 OpenAI / Anthropic 兼容端点。
              </div>
            </div>
            <div className="flex items-center justify-center gap-2 pt-0.5">
              {!host && (
                <button
                  type="button"
                  onClick={() => setActiveSheet('pair')}
                  className="h-8 px-3.5 rounded-full text-xs font-medium pressable"
                  style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                >
                  连接宿主机
                </button>
              )}
              <button
                type="button"
                onClick={() => setAddingProvider(true)}
                className="h-8 px-3.5 rounded-full dsh-soft-btn text-xs font-medium"
              >
                添加自定义供应商
              </button>
            </div>
          </div>
        ) : (
          <div className="dsh-glass-card rounded-[14px] p-4 text-center text-xs dsh-text-ter">
            未找到匹配「{providerQuery.trim()}」的供应商
          </div>
        )
      )}
    </>
  );
}
