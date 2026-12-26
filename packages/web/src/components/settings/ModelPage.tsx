import { useAppFields } from '../../store/useAppFields';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { useCallback, useMemo, useState } from 'react';
import { Check } from '@phosphor-icons/react';
import {
  DEFAULT_REASONING_THINKING_LEVELS,
  EXTENDED_THINKING_LEVELS,
  type ProviderTestResult,
  type PiProviderEntry,
  type PiModelEntry
} from '@pi-go/protocol';
import { THINKING_LABELS } from '../../store/modelSelection';
import { useSettingsSave, type SettingsSaveListener } from '../settingsSave';
import { formatTokenLimit, parseTokenInput } from '../../lib/format';

export interface TestState {
  loading: boolean;
  result?: ProviderTestResult;
}

interface ModelPageProps {
  activeProv: PiProviderEntry;
  activeModel: PiModelEntry;
  mTest?: TestState;
  runModelTest: (providerId: string, modelId: string) => Promise<void>;
  onSaveState: SettingsSaveListener;
}

export function ModelPage({ activeProv, activeModel, mTest, runModelTest, onSaveState }: ModelPageProps) {
  const {
    showToast, togglePinModel, setDefaultModel, defaultModelKey, setSettingsPage,
    updateModelConfig, deleteCustomModel, providerSaving
  } = useAppFields(
    'showToast', 'togglePinModel', 'setDefaultModel', 'defaultModelKey', 'setSettingsPage',
    'updateModelConfig', 'deleteCustomModel', 'providerSaving'
  );
  const currentModelLevels = useMemo(() => {
    return activeModel.thinkingLevels && activeModel.thinkingLevels.length > 0
      ? activeModel.thinkingLevels
      : activeModel.reasoning
        ? [...DEFAULT_REASONING_THINKING_LEVELS]
        : ['off'];
  }, [activeModel]);
  const [editModelCtx, setEditModelCtx] = useState('');
  const [editModelMaxTokens, setEditModelMaxTokens] = useState('');
  const [editModelVision, setEditModelVision] = useState(Boolean(activeModel.vision));
  const [editModelVideo, setEditModelVideo] = useState(Boolean(activeModel.video));
  const [editModelThinkingLevels, setEditModelThinkingLevels] = useState<string[]>(() => [...currentModelLevels]);

  const modelDetailDirty = useMemo(() => {
    const ctxTrimmed = editModelCtx.trim();
    const parsedCtx = ctxTrimmed ? parseTokenInput(ctxTrimmed) : undefined;
    const ctxChanged = ctxTrimmed.length > 0 && (parsedCtx === undefined || parsedCtx !== activeModel.contextWindow);
    const maxTrimmed = editModelMaxTokens.trim();
    const parsedMax = maxTrimmed ? parseTokenInput(maxTrimmed) : undefined;
    const maxChanged = maxTrimmed.length > 0 && (parsedMax === undefined || parsedMax !== activeModel.maxTokens);
    const visionChanged = editModelVision !== Boolean(activeModel.vision);
    const videoChanged = editModelVideo !== Boolean(activeModel.video);
    const levelsChanged = editModelThinkingLevels.join(',') !== currentModelLevels.join(',');
    return ctxChanged || maxChanged || visionChanged || videoChanged || levelsChanged;
  }, [
    activeModel,
    editModelCtx,
    editModelMaxTokens,
    editModelVision,
    editModelVideo,
    editModelThinkingLevels,
    currentModelLevels
  ]);

  const handleSaveModelDetail = useCallback(async (): Promise<boolean> => {
    const levelsChanged = editModelThinkingLevels.join(',') !== currentModelLevels.join(',');
    const matchesPiDefault =
      Boolean(activeModel.defaultThinkingLevels) &&
      editModelThinkingLevels.join(',') === activeModel.defaultThinkingLevels!.join(',');

    const patch: {
      contextWindow?: number;
      maxTokens?: number;
      reasoning?: boolean;
      thinkingLevels?: string[];
      resetThinkingLevels?: boolean;
      vision?: boolean;
      video?: boolean;
    } = {
      vision: editModelVision,
      video: editModelVideo,
      ...(levelsChanged
        ? matchesPiDefault
          ? { resetThinkingLevels: true }
          : {
              reasoning: editModelThinkingLevels.some((l) => l !== 'off'),
              thinkingLevels: editModelThinkingLevels
            }
        : {})
    };

    if (editModelCtx.trim()) {
      const parsedCtx = parseTokenInput(editModelCtx);
      if (!parsedCtx) {
        showToast('上下文窗口格式无效，请填写如 128K、200K、1M 或正整数');
        return false;
      }
      patch.contextWindow = parsedCtx;
    }

    if (editModelMaxTokens.trim()) {
      const parsedMax = parseTokenInput(editModelMaxTokens);
      if (!parsedMax) {
        showToast('最大输出 Token 格式无效，请填写如 8K、16K、64K 或正整数');
        return false;
      }
      patch.maxTokens = parsedMax;
    }

    if (!await updateModelConfig(activeProv.id, activeModel.id, patch)) return false;
    setEditModelCtx('');
    setEditModelMaxTokens('');
    return true;
  }, [
    activeProv,
    activeModel,
    editModelThinkingLevels,
    currentModelLevels,
    editModelVision,
    editModelVideo,
    editModelCtx,
    editModelMaxTokens,
    showToast,
    updateModelConfig
  ]);

  const handleRevertModelDetail = useCallback(() => {
    setEditModelCtx('');
    setEditModelMaxTokens('');
    setEditModelVision(Boolean(activeModel.vision));
    setEditModelVideo(Boolean(activeModel.video));
    setEditModelThinkingLevels([...currentModelLevels]);
  }, [activeModel, currentModelLevels]);

  useSettingsSave(onSaveState, {
    visible: true, dirty: modelDetailDirty, saving: providerSaving,
    onSave: handleSaveModelDetail, onRevert: handleRevertModelDetail
  });

  const mKey = `${activeProv.id}/${activeModel.id}`;
  const isDef = mKey === defaultModelKey;
  const configured = activeProv.authType !== 'none';

  return (
    <>
      {/* Overview + Availability Test Card */}
      <div>
        <div className="px-3 pb-1 flex items-center justify-between">
          <span className="text-[13px] font-medium dsh-text-sec">模型概览与可用性测试</span>
          <span className="text-[11px] font-mono dsh-text-ter">
            {activeModel.custom ? '自定义模型' : 'Pi 内置模型'}
          </span>
        </div>
        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          <div className="px-3 py-2 flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[13.5px] font-semibold">{activeModel.name}</span>
                {isDef && (
                  <span
                    className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold"
                    style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                  >
                    默认模型
                  </span>
                )}
              </div>
              <div className="text-xs font-mono dsh-text-ter break-all">{activeModel.id}</div>
              <div className="text-[11.5px] dsh-text-sec flex items-center gap-1.5 flex-wrap pt-0.5">
                <span>{activeProv.name}</span>
                <span className="dsh-text-ter">·</span>
                <span className="font-mono">{activeProv.api}</span>
                {activeModel.contextWindow && (
                  <>
                    <span className="dsh-text-ter">·</span>
                    <span className="font-mono">上下文 {formatTokenLimit(activeModel.contextWindow)}</span>
                  </>
                )}
                {activeModel.maxTokens && (
                  <>
                    <span className="dsh-text-ter">·</span>
                    <span className="font-mono">最大输出 {formatTokenLimit(activeModel.maxTokens)}</span>
                  </>
                )}
              </div>
            </div>
            <button
              type="button"
              disabled={mTest?.loading}
              onClick={() => void runModelTest(activeProv.id, activeModel.id)}
              className="px-2.5 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold shrink-0 inline-flex items-center gap-1.5 disabled:opacity-65"
            >
              {mTest?.loading && <span className="quiet-arc" style={{ width: 12, height: 12, borderColor: 'color-mix(in srgb, currentColor 28%, transparent)', borderTopColor: 'currentColor' }} />}
              <span>{mTest?.loading ? '测试中…' : '测试可用性'}</span>
            </button>
          </div>

          {mTest?.result && (
            <div
              className="px-3 py-1.5 dsh-hair-t space-y-1 dsh-tab-enter"
              style={{
                background: mTest.result.ok
                  ? 'color-mix(in srgb, var(--dsh-ok) 10%, transparent)'
                  : 'color-mix(in srgb, var(--dsh-err) 10%, transparent)',
                color: mTest.result.ok ? 'var(--dsh-ok)' : 'var(--dsh-err)'
              }}
            >
              <div className="flex items-center justify-between gap-2 text-xs font-medium">
                <span className="break-all">
                  {mTest.result.ok ? '✓ ' : '✕ '}
                  {mTest.result.message}
                </span>
                <span className="font-mono text-[11px] tabular shrink-0 opacity-85">
                  {mTest.result.latencyMs}ms
                </span>
              </div>
              {mTest.result.endpoint && (
                <div className="text-[11px] font-mono opacity-75 break-all">{mTest.result.endpoint}</div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Quick Pin & Default Actions */}
      <div>
        <div className="px-3 pb-1 text-[13px] font-medium dsh-text-sec">快捷切换</div>
        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          <button
            aria-pressed={Boolean(activeModel.pinned && configured)}
            type="button"
            onClick={() => togglePinModel(activeProv.id, activeModel.id)}
            className="w-full px-3 h-10 flex items-center justify-between gap-2 text-left pressable dsh-row"
          >
            <div className="min-w-0">
              <div className="text-[14.5px]">加入主页快捷切换</div>
              {!configured && <div className="text-[11px] dsh-text-ter">需先为 {activeProv.name} 配置密钥</div>}
            </div>
            <ToggleSwitch on={Boolean(activeModel.pinned && configured)} />
          </button>
          <div className="dsh-settings-divider" />
          <button
            type="button"
            disabled={!configured || isDef}
            onClick={() => void setDefaultModel(mKey)}
            className="w-full px-3 h-10 flex items-center justify-between gap-2 text-left pressable dsh-row disabled:opacity-60"
          >
            <span className="text-[14.5px]">设为默认模型</span>
            <span className="text-xs font-medium" style={{ color: isDef ? 'var(--dsh-ok)' : 'var(--dsh-accent)' }}>
              {isDef ? '当前默认' : configured ? '设为默认' : '需先配置密钥'}
            </span>
          </button>
        </div>
      </div>

      {/* Model Parameters, Multimodal & Reasoning Levels Editor */}
      <div>
        <div className="px-3 pb-1 flex items-center justify-between">
          <span className="text-[13px] font-medium dsh-text-sec">模型参数与能力</span>
          <span className="text-[11px] font-mono dsh-text-ter">
            {activeModel.custom ? 'models.json · models' : 'models.json · modelOverrides'}
          </span>
        </div>
        <div className="dsh-glass-card rounded-[14px] p-3 space-y-2.5">
          {/* 1 & 2. Context Window (default placeholder) & Max Output Tokens */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <label className="dsh-text-sec font-medium">上下文窗口</label>
                <span className="text-[11px] font-mono dsh-text-ter">
                  当前 {formatTokenLimit(activeModel.contextWindow) || '128K'}
                </span>
              </div>
              <input
                value={editModelCtx}
                onChange={(e) => setEditModelCtx(e.target.value)}
                placeholder={`默认 ${formatTokenLimit(activeModel.contextWindow) || '128K'}（${activeModel.contextWindow ?? 128_000}）`}
                className="w-full rounded-xl px-3 py-2 text-xs font-mono focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
                style={{ background: 'var(--dsh-pill-bg)' }}
              />
              <div className="flex flex-wrap gap-1 pt-0.5">
                {['64K', '128K', '200K', '256K', '1M'].map((presetCtx) => {
                  const active = editModelCtx.trim().toUpperCase() === presetCtx;
                  return (
                    <button
                      key={presetCtx}
                      type="button"
                      onClick={() => setEditModelCtx(active ? '' : presetCtx)}
                      className="px-2 py-0.5 rounded-full text-[10.5px] font-mono pressable"
                      style={{
                        background: active ? 'var(--dsh-active-row)' : 'var(--dsh-pill-bg)',
                        color: active ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)'
                      }}
                    >
                      {presetCtx}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <label className="dsh-text-sec font-medium">最大输出 Token</label>
                <span className="text-[11px] font-mono dsh-text-ter">
                  {activeModel.maxTokens ? `当前 ${formatTokenLimit(activeModel.maxTokens)}` : '跟随模型'}
                </span>
              </div>
              <input
                value={editModelMaxTokens}
                onChange={(e) => setEditModelMaxTokens(e.target.value)}
                placeholder={
                  activeModel.maxTokens
                    ? `默认 ${formatTokenLimit(activeModel.maxTokens)}（${activeModel.maxTokens}）`
                    : '默认（跟随模型）'
                }
                className="w-full rounded-xl px-3 py-2 text-xs font-mono focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
                style={{ background: 'var(--dsh-pill-bg)' }}
              />
              <div className="flex flex-wrap gap-1 pt-0.5">
                {['8K', '16K', '32K', '64K'].map((presetMax) => {
                  const active = editModelMaxTokens.trim().toUpperCase() === presetMax;
                  return (
                    <button
                      key={presetMax}
                      type="button"
                      onClick={() => setEditModelMaxTokens(active ? '' : presetMax)}
                      className="px-2 py-0.5 rounded-full text-[10.5px] font-mono pressable"
                      style={{
                        background: active ? 'var(--dsh-active-row)' : 'var(--dsh-pill-bg)',
                        color: active ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)'
                      }}
                    >
                      {presetMax}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* 3. Multimodal Capabilities (Image & Video) */}
          <div className="pt-2 dsh-hair-t space-y-2">
            <div className="text-xs dsh-text-sec font-medium">模型多模态能力</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                aria-pressed={editModelVision}
                type="button"
                onClick={() => setEditModelVision((v) => !v)}
                className="px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-2 text-left pressable"
                style={{ background: 'var(--dsh-pill-bg)' }}
              >
                <div className="min-w-0">
                  <div className="text-[13.5px] font-medium">图片（Image）</div>
                  <div className="text-[11px] dsh-text-ter truncate">支持图像识别输入</div>
                </div>
                <ToggleSwitch on={editModelVision} />
              </button>
              <button
                aria-pressed={editModelVideo}
                type="button"
                onClick={() => setEditModelVideo((v) => !v)}
                className="px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-2 text-left pressable"
                style={{ background: 'var(--dsh-pill-bg)' }}
              >
                <div className="min-w-0">
                  <div className="text-[13.5px] font-medium">视频（Video）</div>
                  <div className="text-[11px] dsh-text-ter truncate">支持视频理解输入</div>
                </div>
                <ToggleSwitch on={editModelVideo} />
              </button>
            </div>
          </div>

          {/* 4. Reasoning Levels */}
          <div className="pt-2 dsh-hair-t space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs dsh-text-sec font-medium">推理等级（Reasoning Levels）</span>
              <div className="flex items-center gap-2">
                {activeModel.defaultThinkingLevels &&
                  (activeModel.thinkingLevelsCustom ||
                    editModelThinkingLevels.join(',') !== activeModel.defaultThinkingLevels.join(',')) && (
                    <button
                      type="button"
                      onClick={async () => {
                        if (activeModel.thinkingLevelsCustom &&
                            !await updateModelConfig(activeProv.id, activeModel.id, { resetThinkingLevels: true })) return;
                        setEditModelThinkingLevels([...(activeModel.defaultThinkingLevels ?? ['off'])]);
                      }}
                      className="text-[11px] font-medium pressable"
                      style={{ color: 'var(--dsh-accent)' }}
                    >
                      恢复 Pi 默认
                    </button>
                  )}
                <span className="text-[11px] dsh-text-ter">
                  {editModelThinkingLevels.some((l) => l !== 'off')
                    ? `已选 ${editModelThinkingLevels.length} 档`
                    : '已关闭推理'}
                </span>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {EXTENDED_THINKING_LEVELS.map((lvl) => {
                const selected = editModelThinkingLevels.includes(lvl);
                return (
                  <button
                    key={lvl}
                    type="button"
                    onClick={() => {
                      setEditModelThinkingLevels((prev) => {
                        if (prev.includes(lvl)) {
                          const next = prev.filter((x) => x !== lvl);
                          return next.length > 0 ? next : ['off'];
                        }
                        return EXTENDED_THINKING_LEVELS.filter((x) => prev.includes(x) || x === lvl);
                      });
                    }}
                    className="px-3 py-1.5 rounded-full text-xs font-medium pressable inline-flex items-center gap-1"
                    style={{
                      background: selected ? 'var(--dsh-active-row)' : 'var(--dsh-pill-bg)',
                      color: selected ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)'
                    }}
                  >
                    {selected && <Check size={11} weight="bold" />}
                    <span>{THINKING_LABELS[lvl] || lvl}</span>
                    <span className="text-[10.5px] font-mono opacity-65">{lvl}</span>
                  </button>
                );
              })}
            </div>
            <div className="text-[11px] dsh-text-ter">
              默认自动读取 Pi 模型定义
              {activeModel.defaultThinkingLevels && activeModel.defaultThinkingLevels.length > 0
                ? `（${activeModel.defaultThinkingLevels.map((l) => THINKING_LABELS[l] || l).join(' / ')}）`
                : ''}
              ；仅在手动调整时保存为自定义覆盖。
            </div>
          </div>
        </div>
      </div>

      {activeModel.custom && (
        <button
          type="button"
          onClick={async () => {
            if (await deleteCustomModel(activeProv.id, activeModel.id)) setSettingsPage('provider-detail');
          }}
          className="w-full h-9 rounded-full text-xs font-medium pressable"
          style={{ background: 'color-mix(in srgb, var(--dsh-err) 11%, transparent)', color: 'var(--dsh-err)' }}
        >
          删除自定义模型「{activeModel.name}」
        </button>
      )}
    </>
  );
}
