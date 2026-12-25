import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowClockwise,
  ArrowCounterClockwise,
  ArrowDown,
  ArrowUp,
  Brain,
  Check,
  Code,
  Database,
  Eye,
  EyeSlash,
  Gauge,
  MoonStars,
  Plus,
  SlidersHorizontal,
  Sparkle,
  WarningCircle,
  X
} from '@phosphor-icons/react';
import {
  areMagicContextSettingsEqual,
  cloneMagicContextSettings,
  createDefaultMagicContextSettings,
  DEFAULT_DREAMER_TASK_SCHEDULES,
  MAGIC_CONTEXT_DREAMER_TASK_IDS,
  MAGIC_CONTEXT_LOCAL_DTYPES,
  MAGIC_CONTEXT_PI_THINKING_LEVELS,
  type MagicContextConfigResult,
  type MagicContextConfigUpdateParams,
  type MagicContextDreamerTaskId,
  type MagicContextEmbeddingFallbackProvider,
  type MagicContextEmbeddingProvider,
  type MagicContextLocalDtype,
  type MagicContextLocalRuntime,
  type MagicContextPiThinkingLevel,
  type MagicContextPromptSurface,
  type MagicContextRerankProvider,
  type MagicContextSettings
} from '@pi-go/protocol';

type McTab = 'historian' | 'compaction' | 'dreamer' | 'memory' | 'system' | 'jsonc';

export interface SelectableModelOption {
  key: string;
  label: string;
}

export interface MagicContextSettingsSubpageProps {
  pluginUiEnabled: boolean;
  onTogglePluginUi: () => void;
  config: MagicContextConfigResult | null;
  connected: boolean;
  selectableModels: SelectableModelOption[];
  onRefresh: () => Promise<unknown>;
  onSave: (patch: MagicContextConfigUpdateParams) => Promise<MagicContextConfigResult | null>;
  onShowToast: (msg: string) => void;
}

interface DreamerTaskMeta {
  id: MagicContextDreamerTaskId;
  title: string;
  desc: string;
  fallbackSchedule: string;
  extraField?: 'recencyDays' | 'maxTokens' | 'promotionThreshold';
  privacy?: boolean;
}

const DREAMER_TASK_META: DreamerTaskMeta[] = [
  {
    id: 'map-memories',
    title: '记忆文件映射',
    desc: '将项目记忆关联到对应源码文件，供精准变更核验使用',
    fallbackSchedule: '0 2 * * *'
  },
  {
    id: 'verify',
    title: '增量变更核验',
    desc: '仅重新核验所关联文件发生改动的记忆，清理或修正过期事实',
    fallbackSchedule: '0 3 * * *'
  },
  {
    id: 'verify-broad',
    title: '全量代码核验',
    desc: '忽略变更门控，定期对所有文件关联记忆执行全量核验',
    fallbackSchedule: '0 4 * * 0'
  },
  {
    id: 'curate',
    title: '记忆整理去重',
    desc: '合并重复条目、精炼表述并归档低价值记忆',
    fallbackSchedule: '0 4 * * 0'
  },
  {
    id: 'compress-cues',
    title: '压缩检索线索',
    desc: '提炼记忆的紧凑关键词线索，提升自动召回效率',
    fallbackSchedule: '0 4 * * *'
  },
  {
    id: 'classify-memories',
    title: '记忆重要性分类',
    desc: '评估记忆的重要性、作用域与共享级别，聚焦高价值召回',
    fallbackSchedule: '0 6 * * *'
  },
  {
    id: 'retrospective',
    title: '纠错复盘学习',
    desc: '扫描近期用户纠正或重复解释的对话，自动沉淀项目经验教训',
    fallbackSchedule: '0 5 * * *',
    extraField: 'recencyDays'
  },
  {
    id: 'maintain-docs',
    title: '架构文档维护',
    desc: '提出 ARCHITECTURE.md / STRUCTURE.md 修订建议（默认关闭，不直接改文件）',
    fallbackSchedule: '0 4 * * 0',
    extraField: 'maxTokens'
  },
  {
    id: 'promote-primers',
    title: '晋升入门指南',
    desc: '将反复出现的常驻问题自动晋升为持久化 Primer 指南',
    fallbackSchedule: '0 3 * * *',
    extraField: 'promotionThreshold'
  },
  {
    id: 'refresh-primers',
    title: '刷新过期指南',
    desc: '对照最新代码重新调研过期 Primer 并更新答案',
    fallbackSchedule: '0 3 * * *'
  },
  {
    id: 'evaluate-smart-notes',
    title: '评估智能便签',
    desc: '评估 ctx_note 条件便签，条件满足时在对话中主动浮现',
    fallbackSchedule: '0 3 * * *'
  },
  {
    id: 'review-user-memories',
    title: '跨项目用户偏好',
    desc: '从行为观察中提炼用户习惯到 <user-profile>（涉及隐私，可按需关闭）',
    fallbackSchedule: '0 3 * * *',
    extraField: 'promotionThreshold',
    privacy: true
  }
];

const THINKING_SHORT_LABELS: Record<MagicContextPiThinkingLevel | '', string> = {
  '': '默认',
  off: '关',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大'
};

function ToggleSwitch({ on }: { on: boolean }) {
  return (
    <span
      className="dsh-toggle-track w-[42px] h-[25px] rounded-full p-[2.5px] inline-flex items-center shrink-0"
      style={{ background: on ? 'var(--dsh-accent)' : 'var(--dsh-pill-bg)' }}
    >
      <span
        className="dsh-toggle-knob w-5 h-5 rounded-full bg-white shadow-sm"
        style={{ transform: `translateX(${on ? '17px' : '0px'})` }}
      />
    </span>
  );
}

function ReloadBadge({ mode }: { mode: 'live' | 'restart' }) {
  return (
    <span
      className="px-1.5 py-[1px] rounded-full text-[9.5px] font-medium shrink-0"
      style={{
        background:
          mode === 'live'
            ? 'color-mix(in srgb, var(--dsh-ok) 12%, transparent)'
            : 'color-mix(in srgb, var(--dsh-warn) 14%, transparent)',
        color: mode === 'live' ? 'var(--dsh-ok)' : 'var(--dsh-warn)'
      }}
    >
      {mode === 'live' ? '热生效' : '需重启'}
    </span>
  );
}

function KeyBadge({ name }: { name: string }) {
  return (
    <span
      className="px-1.5 py-[1px] rounded-md font-mono text-[10px] dsh-text-ter shrink-0"
      style={{ background: 'var(--dsh-pill-bg)' }}
    >
      {name}
    </span>
  );
}

function SectionGroup({
  title,
  subtitle,
  rightSlot,
  children
}: {
  title: string;
  subtitle?: string;
  rightSlot?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <div className="px-2.5 flex items-baseline justify-between gap-2">
        <div className="min-w-0">
          <span className="text-[12.5px] font-semibold dsh-text-sec">{title}</span>
          {subtitle && <span className="text-[11px] dsh-text-ter ml-2">{subtitle}</span>}
        </div>
        {rightSlot}
      </div>
      <div className="dsh-glass-card rounded-[14px] overflow-hidden">{children}</div>
    </div>
  );
}

function ToggleRow({
  label,
  configKey,
  desc,
  reload,
  checked,
  disabled,
  onChange
}: {
  label: string;
  configKey?: string;
  desc?: string;
  reload?: 'live' | 'restart';
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left pressable dsh-row disabled:opacity-50"
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-[13px] font-medium">{label}</span>
          {configKey && <KeyBadge name={configKey} />}
          {reload && <ReloadBadge mode={reload} />}
        </div>
        {desc && <div className="text-[11px] dsh-text-ter mt-0.5 leading-relaxed">{desc}</div>}
      </div>
      <ToggleSwitch on={checked} />
    </button>
  );
}

function SegmentedRow<T extends string>({
  label,
  configKey,
  desc,
  reload,
  value,
  options,
  disabled,
  onChange
}: {
  label: string;
  configKey?: string;
  desc?: string;
  reload?: 'live' | 'restart';
  value: T;
  options: Array<{ value: T; label: string }>;
  disabled?: boolean;
  onChange: (next: T) => void;
}) {
  return (
    <div className="px-3.5 py-2.5 flex items-center justify-between gap-3 flex-wrap">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-[13px] font-medium">{label}</span>
          {configKey && <KeyBadge name={configKey} />}
          {reload && <ReloadBadge mode={reload} />}
        </div>
        {desc && <div className="text-[11px] dsh-text-ter mt-0.5 leading-relaxed">{desc}</div>}
      </div>
      <div
        className="p-0.5 rounded-full inline-flex items-center gap-0.5 shrink-0 flex-wrap"
        style={{ background: 'var(--dsh-pill-bg)' }}
      >
        {options.map((opt) => {
          const active = opt.value === value;
          return (
            <button
              key={opt.value}
              type="button"
              disabled={disabled}
              onClick={() => onChange(opt.value)}
              className="px-2.5 py-1 rounded-full text-[11px] font-medium pressable whitespace-nowrap disabled:opacity-50"
              style={{
                background: active ? 'var(--dsh-glass-strong)' : 'transparent',
                color: active ? 'var(--dsh-text)' : 'var(--dsh-text-secondary)'
              }}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function NumberInputRow({
  label,
  configKey,
  desc,
  reload,
  value,
  placeholder,
  unit,
  min,
  max,
  step,
  presets,
  perModelMapNotice,
  disabled,
  onChange
}: {
  label: string;
  configKey?: string;
  desc?: string;
  reload?: 'live' | 'restart';
  value: number | undefined;
  placeholder?: string;
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  presets?: Array<{ label: string; value: number | undefined }>;
  perModelMapNotice?: boolean;
  disabled?: boolean;
  onChange: (next: number | undefined) => void;
}) {
  return (
    <div className="px-3.5 py-2.5 space-y-2">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[13px] font-medium">{label}</span>
            {configKey && <KeyBadge name={configKey} />}
            {reload && <ReloadBadge mode={reload} />}
          </div>
          {desc && <div className="text-[11px] dsh-text-ter mt-0.5 leading-relaxed">{desc}</div>}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <input
            type="number"
            disabled={disabled}
            min={min}
            max={max}
            step={step}
            value={value === undefined ? '' : value}
            placeholder={placeholder ?? '自动'}
            onChange={(e) => {
              const raw = e.target.value.trim();
              if (!raw) {
                onChange(undefined);
                return;
              }
              const parsed = Number(raw);
              if (Number.isFinite(parsed)) onChange(parsed);
            }}
            className="w-24 h-8 rounded-xl px-2.5 text-xs font-mono text-right tabular focus:outline-none disabled:opacity-50"
            style={{ background: 'var(--dsh-pill-bg)' }}
          />
          {unit && <span className="text-[11px] font-mono dsh-text-ter min-w-[24px]">{unit}</span>}
        </div>
      </div>

      {presets && presets.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          {presets.map((p) => {
            const active = p.value === value;
            return (
              <button
                key={p.label}
                type="button"
                disabled={disabled}
                onClick={() => onChange(p.value)}
                className="px-2 py-0.5 rounded-full text-[11px] font-mono pressable disabled:opacity-50"
                style={{
                  background: active ? 'var(--dsh-pill-active-bg)' : 'var(--dsh-pill-bg)',
                  color: active ? 'var(--dsh-pill-active-fg)' : 'var(--dsh-text-secondary)'
                }}
              >
                {p.label}
              </button>
            );
          })}
        </div>
      )}

      {perModelMapNotice && (
        <div className="text-[10.5px] dsh-text-ter flex items-center gap-1">
          <WarningCircle size={12} style={{ color: 'var(--dsh-warn)' }} />
          <span>当前为按模型映射表，修改此处仅更新 default 默认值，不覆盖已配置的单模型规则。</span>
        </div>
      )}
    </div>
  );
}

function ModelSpecBlock({
  label,
  configKey,
  desc,
  model,
  thinkingLevel,
  fallbackModels,
  selectableModels,
  placeholder,
  disabled,
  onChangeModel,
  onChangeThinking,
  onChangeFallbacks
}: {
  label: string;
  configKey: string;
  desc: string;
  model: string;
  thinkingLevel: MagicContextPiThinkingLevel | '';
  fallbackModels: string[];
  selectableModels: SelectableModelOption[];
  placeholder: string;
  disabled?: boolean;
  onChangeModel: (next: string) => void;
  onChangeThinking: (next: MagicContextPiThinkingLevel | '') => void;
  onChangeFallbacks: (next: string[]) => void;
}) {
  const [fallbackDraft, setFallbackDraft] = useState('');

  const addFallback = (val: string) => {
    const clean = val.trim();
    if (!clean || fallbackModels.includes(clean)) return;
    onChangeFallbacks([...fallbackModels, clean]);
    setFallbackDraft('');
  };

  const moveFallback = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= fallbackModels.length) return;
    const next = [...fallbackModels];
    const tmp = next[index]!;
    next[index] = next[target]!;
    next[target] = tmp;
    onChangeFallbacks(next);
  };

  return (
    <div className="px-3.5 py-3 space-y-3">
      {/* Primary Model */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[13px] font-semibold">{label}</span>
            <KeyBadge name={configKey} />
            <ReloadBadge mode="live" />
          </div>
          <span className="text-[11px] dsh-text-ter">{desc}</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {selectableModels.length > 0 && (
            <select
              disabled={disabled}
              value={selectableModels.some((m) => m.key === model) ? model : ''}
              onChange={(e) => {
                if (e.target.value) onChangeModel(e.target.value);
              }}
              className="w-full h-9 rounded-xl px-2.5 text-xs focus:outline-none disabled:opacity-50"
              style={{ background: 'var(--dsh-pill-bg)' }}
            >
              <option value="">从已选模型中快速填充…</option>
              {selectableModels.map((m) => (
                <option key={m.key} value={m.key}>
                  {m.label}
                </option>
              ))}
            </select>
          )}
          <div className={`relative ${selectableModels.length > 0 ? '' : 'sm:col-span-2'}`}>
            <input
              type="text"
              disabled={disabled}
              value={model}
              onChange={(e) => onChangeModel(e.target.value)}
              placeholder={placeholder}
              className="w-full h-9 rounded-xl pl-2.5 pr-7 text-xs font-mono focus:outline-none disabled:opacity-50"
              style={{ background: 'var(--dsh-pill-bg)' }}
            />
            {model && !disabled && (
              <button
                type="button"
                onClick={() => onChangeModel('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 w-5 h-5 rounded-full flex items-center justify-center dsh-text-ter hover:text-[var(--dsh-text)]"
                title="清空模型"
              >
                <X size={11} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Pi Thinking Level */}
      <div className="pt-2.5 dsh-hair-t space-y-1.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-medium">Pi 思考深度</span>
            <KeyBadge name={`${configKey.replace(/\.model$/, '.thinking_level')}`} />
          </div>
          <span className="text-[10.5px] dsh-text-ter">仅作用于 Pi 隐藏子代理</span>
        </div>
        <div
          className="p-0.5 rounded-full flex items-center gap-0.5 flex-wrap"
          style={{ background: 'var(--dsh-pill-bg)' }}
        >
          {(['', ...MAGIC_CONTEXT_PI_THINKING_LEVELS] as Array<MagicContextPiThinkingLevel | ''>).map((lvl) => {
            const active = thinkingLevel === lvl;
            return (
              <button
                key={lvl || 'default'}
                type="button"
                disabled={disabled}
                onClick={() => onChangeThinking(lvl)}
                className="flex-1 min-w-[38px] py-1 px-1.5 rounded-full text-[11px] font-medium pressable whitespace-nowrap disabled:opacity-50"
                style={{
                  background: active ? 'var(--dsh-glass-strong)' : 'transparent',
                  color: active ? 'var(--dsh-text)' : 'var(--dsh-text-secondary)'
                }}
                title={lvl ? `thinking_level: "${lvl}"` : '不指定（跟随默认）'}
              >
                {THINKING_SHORT_LABELS[lvl]}
              </button>
            );
          })}
        </div>
      </div>

      {/* Fallback Models Chain */}
      <div className="pt-2.5 dsh-hair-t space-y-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-medium">回退模型链</span>
            <KeyBadge name={`${configKey.replace(/\.model$/, '.fallback_models')}`} />
          </div>
          <span className="text-[10.5px] dsh-text-ter">主模型失败时按顺序尝试（不回退到会话主模型）</span>
        </div>

        {fallbackModels.length > 0 && (
          <div className="space-y-1">
            {fallbackModels.map((fb, idx) => (
              <div
                key={`${fb}-${idx}`}
                className="h-8 px-2.5 rounded-xl flex items-center justify-between gap-2"
                style={{ background: 'var(--dsh-pill-bg)' }}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-[10.5px] font-mono dsh-text-ter tabular w-4">{idx + 1}.</span>
                  <span className="text-xs font-mono truncate">{fb}</span>
                </div>
                <div className="flex items-center gap-0.5 shrink-0">
                  <button
                    type="button"
                    disabled={disabled || idx === 0}
                    onClick={() => moveFallback(idx, -1)}
                    className="w-6 h-6 rounded-md flex items-center justify-center dsh-text-sec hover:bg-[var(--dsh-glass-strong)] disabled:opacity-30"
                    title="上移优先级"
                  >
                    <ArrowUp size={11} />
                  </button>
                  <button
                    type="button"
                    disabled={disabled || idx === fallbackModels.length - 1}
                    onClick={() => moveFallback(idx, 1)}
                    className="w-6 h-6 rounded-md flex items-center justify-center dsh-text-sec hover:bg-[var(--dsh-glass-strong)] disabled:opacity-30"
                    title="下移优先级"
                  >
                    <ArrowDown size={11} />
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onChangeFallbacks(fallbackModels.filter((_, i) => i !== idx))}
                    className="w-6 h-6 rounded-md flex items-center justify-center dsh-text-ter hover:text-[var(--dsh-err)]"
                    title="移除"
                  >
                    <X size={11} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="flex items-center gap-1.5 flex-wrap sm:flex-nowrap">
          {selectableModels.length > 0 && (
            <select
              disabled={disabled}
              value=""
              onChange={(e) => {
                if (e.target.value) addFallback(e.target.value);
              }}
              className="h-8 rounded-xl px-2 text-xs focus:outline-none sm:w-44 w-full disabled:opacity-50"
              style={{ background: 'var(--dsh-pill-bg)' }}
            >
              <option value="">＋ 从已选模型添加…</option>
              {selectableModels
                .filter((m) => m.key !== model && !fallbackModels.includes(m.key))
                .map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.label}
                  </option>
                ))}
            </select>
          )}
          <div className="flex items-center gap-1.5 flex-1 min-w-[160px]">
            <input
              type="text"
              disabled={disabled}
              value={fallbackDraft}
              onChange={(e) => setFallbackDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addFallback(fallbackDraft);
                }
              }}
              placeholder="手动输入 provider/model-id 后回车添加"
              className="flex-1 h-8 rounded-xl px-2.5 text-xs font-mono focus:outline-none disabled:opacity-50"
              style={{ background: 'var(--dsh-pill-bg)' }}
            />
            <button
              type="button"
              disabled={disabled || !fallbackDraft.trim()}
              onClick={() => addFallback(fallbackDraft)}
              className="h-8 px-2.5 rounded-xl dsh-key-btn text-xs font-medium inline-flex items-center gap-1 disabled:opacity-40 shrink-0"
            >
              <Plus size={12} />
              <span>添加</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Light client-side JSONC validator for immediate syntax feedback in the JSONC tab. */
function validateClientJsonc(raw: string): { ok: true; formatted: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, formatted: '{}' };
  let noComments = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    const next = trimmed[i + 1];
    if (inString) {
      noComments += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < trimmed.length && trimmed[i] !== '\n') i++;
      if (i < trimmed.length && trimmed[i] === '\n') noComments += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < trimmed.length) {
        if (trimmed[i] === '*' && trimmed[i + 1] === '/') {
          i++;
          break;
        }
        if (trimmed[i] === '\n') noComments += '\n';
        i++;
      }
      continue;
    }
    noComments += ch;
  }
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i]!;
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j]!)) j++;
      if (noComments[j] === '}' || noComments[j] === ']') continue;
    }
    cleaned += ch;
  }
  try {
    const parsed = JSON.parse(cleaned);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: '根节点必须为 JSON 对象 { ... }' };
    }
    return { ok: true, formatted: JSON.stringify(parsed, null, 2) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function MagicContextSettingsSubpage({
  pluginUiEnabled,
  onTogglePluginUi,
  config,
  connected,
  selectableModels,
  onRefresh,
  onSave,
  onShowToast
}: MagicContextSettingsSubpageProps) {
  const [tab, setTab] = useState<McTab>('historian');
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [showEmbKey, setShowEmbKey] = useState(false);
  const [showRerankKey, setShowRerankKey] = useState(false);

  const serverBaseline = useMemo<MagicContextSettings>(() => {
    if (config?.settings) return cloneMagicContextSettings(config.settings);
    const fallback = createDefaultMagicContextSettings();
    if (config) {
      fallback.enabled = config.enabled;
      fallback.historian.model = config.historianModel || '';
      fallback.dreamer.enabled = Boolean(config.dreamerEnabled);
      fallback.dreamer.model = config.dreamerModel || '';
      fallback.compaction.executeThresholdPct = config.executeThresholdPct ?? 65;
    }
    return fallback;
  }, [config]);

  const [draft, setDraft] = useState<MagicContextSettings>(() => cloneMagicContextSettings(serverBaseline));
  const [skipSigDraft, setSkipSigDraft] = useState(() => serverBaseline.systemPromptInjection.skipSignatures.join('\n'));
  const [rawJsoncDraft, setRawJsoncDraft] = useState(() => config?.rawJsonc ?? '{}');

  useEffect(() => {
    setDraft(cloneMagicContextSettings(serverBaseline));
    setSkipSigDraft(serverBaseline.systemPromptInjection.skipSignatures.join('\n'));
  }, [serverBaseline]);

  useEffect(() => {
    if (typeof config?.rawJsonc === 'string') {
      setRawJsoncDraft(config.rawJsonc);
    }
  }, [config?.rawJsonc]);

  const perModelSet = useMemo(() => new Set(config?.perModelMapKeys ?? []), [config?.perModelMapKeys]);
  const isDirty = useMemo(() => !areMagicContextSettingsEqual(draft, serverBaseline), [draft, serverBaseline]);
  const isRawDirty = rawJsoncDraft !== (config?.rawJsonc ?? '{}');
  const rawValidation = useMemo(() => validateClientJsonc(rawJsoncDraft), [rawJsoncDraft]);

  const updateDraft = (fn: (prev: MagicContextSettings) => MagicContextSettings) => {
    setDraft((prev) => fn(cloneMagicContextSettings(prev)));
  };

  const handleSaveStructured = async () => {
    if (!connected) {
      onShowToast('请先连接宿主机后再保存配置');
      return;
    }
    const thr = draft.compaction.executeThresholdPct;
    if (!Number.isFinite(thr) || thr < 20 || thr > 90) {
      onShowToast('自动压缩触发阈值需在 20% – 90% 之间');
      return;
    }
    const nextSettings = cloneMagicContextSettings(draft);
    nextSettings.systemPromptInjection.skipSignatures = skipSigDraft
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (nextSettings.dreamer.enabled && !nextSettings.dreamer.model.trim()) {
      if (nextSettings.historian.model.trim()) {
        nextSettings.dreamer.model = nextSettings.historian.model.trim();
      } else {
        onShowToast('启用 Dreamer 时请先指定 Dreamer 或 Historian 模型');
        setTab('dreamer');
        return;
      }
    }

    if (
      nextSettings.embedding.provider === 'openai-compatible' &&
      (!nextSettings.embedding.endpoint.trim() || !nextSettings.embedding.model.trim())
    ) {
      onShowToast('远程 Embedding 需填写 Endpoint 与模型名称');
      setTab('memory');
      return;
    }

    if (
      nextSettings.rerank.provider === 'remote' &&
      (!nextSettings.rerank.endpoint.trim() || !nextSettings.rerank.model.trim())
    ) {
      onShowToast('远程 Rerank 需填写 Endpoint 与模型名称');
      setTab('memory');
      return;
    }

    setSaving(true);
    try {
      await onSave({ settings: nextSettings });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveRawJsonc = async () => {
    if (!connected) {
      onShowToast('请先连接宿主机后再保存配置');
      return;
    }
    if (!rawValidation.ok) {
      onShowToast(`JSONC 语法错误：${rawValidation.error}`);
      return;
    }
    setSaving(true);
    try {
      await onSave({ rawJsonc: rawJsoncDraft });
    } finally {
      setSaving(false);
    }
  };

  const enabledDreamerTaskCount = MAGIC_CONTEXT_DREAMER_TASK_IDS.filter(
    (id) => Boolean(draft.dreamer.tasks[id]?.schedule?.trim())
  ).length;

  const tabs: Array<{ id: McTab; label: string; icon: React.ReactNode }> = [
    { id: 'historian', label: '摘要', icon: <Sparkle size={13} /> },
    { id: 'compaction', label: '压缩', icon: <Gauge size={13} /> },
    { id: 'dreamer', label: '梦境', icon: <MoonStars size={13} /> },
    { id: 'memory', label: '记忆', icon: <Database size={13} /> },
    { id: 'system', label: '系统', icon: <SlidersHorizontal size={13} /> },
    { id: 'jsonc', label: 'JSONC', icon: <Code size={13} /> }
  ];

  const controlsDisabled = saving || !connected;

  return (
    <div className="space-y-3.5 pb-4">
      {/* 1. Compact Header Card: UI Plugin Enable + Host Status + Master Toggle */}
      <div className="dsh-glass-card rounded-[14px] overflow-hidden">
        <div className="px-3.5 py-2.5 flex items-center justify-between gap-2.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
              style={{ background: 'rgba(155, 123, 216, 0.14)', color: '#9B7BD8' }}
            >
              <Brain size={19} />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[14px] font-semibold">Magic Context</span>
                <span
                  className="px-2 py-0.5 rounded-full text-[10.5px] font-medium"
                  style={{
                    background: config?.installed
                      ? 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)'
                      : 'var(--dsh-pill-bg)',
                    color: config?.installed ? 'var(--dsh-ok)' : 'var(--dsh-text-tertiary)'
                  }}
                >
                  {config?.installed ? '宿主机已安装' : '未检测到扩展'}
                </span>
              </div>
              <div className="text-[11px] font-mono dsh-text-ter truncate mt-0.5">
                {config?.configPath || '~/.config/cortexkit/magic-context.jsonc'}
              </div>
            </div>
          </div>

          <button
            type="button"
            disabled={!connected || refreshing}
            onClick={() => {
              setRefreshing(true);
              void onRefresh().finally(() => setRefreshing(false));
            }}
            className="w-8 h-8 rounded-full dsh-key-btn flex items-center justify-center shrink-0 disabled:opacity-40"
            title="从宿主机重新读取 magic-context.jsonc"
          >
            <ArrowClockwise size={14} className={refreshing ? 'animate-spin' : ''} />
          </button>
        </div>

        <div className="dsh-settings-divider" />
        <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-[var(--dsh-hairline)]">
          <button
            type="button"
            onClick={onTogglePluginUi}
            className="px-3.5 py-2 flex items-center justify-between gap-2 text-left pressable dsh-row"
          >
            <div className="min-w-0">
              <div className="text-xs font-medium">前端面板集成</div>
              <div className="text-[10.5px] dsh-text-ter truncate">概览卡片与上下文详情页</div>
            </div>
            <ToggleSwitch on={pluginUiEnabled} />
          </button>

          <button
            type="button"
            disabled={controlsDisabled}
            onClick={() => updateDraft((p) => ({ ...p, enabled: !p.enabled }))}
            className="px-3.5 py-2 flex items-center justify-between gap-2 text-left pressable dsh-row disabled:opacity-50"
          >
            <div className="min-w-0">
              <div className="text-xs font-medium flex items-center gap-1">
                <span>宿主机总开关</span>
                <KeyBadge name="enabled" />
              </div>
              <div className="text-[10.5px] dsh-text-ter truncate">控制 magic-context.jsonc 启停</div>
            </div>
            <ToggleSwitch on={draft.enabled} />
          </button>
        </div>
      </div>

      {/* 2. Clean Category Segmented Tabs */}
      <div
        className="p-1 rounded-[14px] grid grid-cols-3 sm:grid-cols-6 gap-1"
        style={{ background: 'var(--dsh-pill-bg)' }}
      >
        {tabs.map((t) => {
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className="h-8 px-2 rounded-[10px] text-[11.5px] font-semibold inline-flex items-center justify-center gap-1 pressable"
              style={{
                background: active ? 'var(--dsh-glass-strong)' : 'transparent',
                color: active ? 'var(--dsh-text)' : 'var(--dsh-text-secondary)',
                boxShadow: active ? '0 1px 3px rgba(0,0,0,0.06)' : undefined
              }}
            >
              {t.icon}
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      {/* ═══════════════════════ TAB 1: HISTORIAN ═══════════════════════ */}
      {tab === 'historian' && (
        <div className="space-y-3.5 dsh-tab-enter">
          <SectionGroup title="Historian 模型与回退" subtitle="后台异步压缩历史分区，不阻塞主对话">
            <ModelSpecBlock
              label="主摘要模型"
              configKey="historian.pi.model"
              desc="Pi 宿主机必须指定才执行自动摘要"
              model={draft.historian.model}
              thinkingLevel={draft.historian.thinkingLevel}
              fallbackModels={draft.historian.fallbackModels}
              selectableModels={selectableModels}
              placeholder="provider/model-id（如 opencode-go/iceman-contributor-free）"
              disabled={controlsDisabled}
              onChangeModel={(model) => updateDraft((p) => ({ ...p, historian: { ...p.historian, model } }))}
              onChangeThinking={(thinkingLevel) =>
                updateDraft((p) => ({ ...p, historian: { ...p.historian, thinkingLevel } }))
              }
              onChangeFallbacks={(fallbackModels) =>
                updateDraft((p) => ({ ...p, historian: { ...p.historian, fallbackModels } }))
              }
            />
          </SectionGroup>

          <SectionGroup title="摘要质量与执行参数" subtitle="均支持下次运行热生效（除温度外）">
            <ToggleRow
              label="启用 Historian 摘要代理"
              configKey="historian.disable"
              desc="关闭后保留模型配置但不执行历史分区摘要（等价于 historian.disable: true）"
              checked={!draft.historian.disable}
              disabled={controlsDisabled}
              onChange={(on) => updateDraft((p) => ({ ...p, historian: { ...p.historian, disable: !on } }))}
            />
            <div className="dsh-settings-divider" />
            <ToggleRow
              label="二次精修编辑 Pass"
              configKey="historian.two_pass"
              reload="live"
              desc="在首次摘要后再跑一次编辑 Pass，清理低信号 U: 行与跨分区重复信息（约增加 1 次 API 调用）"
              checked={draft.historian.twoPass}
              disabled={controlsDisabled}
              onChange={(twoPass) => updateDraft((p) => ({ ...p, historian: { ...p.historian, twoPass } }))}
            />
            <div className="dsh-settings-divider" />
            <NumberInputRow
              label="单次调用超时"
              configKey="historian_timeout_ms"
              reload="live"
              desc="单次 Historian 请求的最大等待时长（最低 60 秒，默认 600 秒）"
              value={Math.round(draft.historian.timeoutMs / 1000)}
              unit="秒"
              min={60}
              max={3600}
              presets={[
                { label: '120s', value: 120 },
                { label: '300s', value: 300 },
                { label: '600s', value: 600 },
                { label: '900s', value: 900 }
              ]}
              disabled={controlsDisabled}
              onChange={(sec) =>
                updateDraft((p) => ({
                  ...p,
                  historian: { ...p.historian, timeoutMs: Math.max(60, sec ?? 600) * 1000 }
                }))
              }
            />
            <div className="dsh-settings-divider" />
            <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-[var(--dsh-hairline)]">
              <NumberInputRow
                label="最大输出 Token"
                configKey="historian.maxTokens"
                reload="live"
                desc="思考型模型建议预留充足输出预算"
                value={draft.historian.maxTokens}
                placeholder="默认"
                min={512}
                max={128000}
                step={512}
                presets={[
                  { label: '默认', value: undefined },
                  { label: '4096', value: 4096 },
                  { label: '8192', value: 8192 },
                  { label: '16384', value: 16384 }
                ]}
                disabled={controlsDisabled}
                onChange={(maxTokens) => updateDraft((p) => ({ ...p, historian: { ...p.historian, maxTokens } }))}
              />
              <NumberInputRow
                label="采样温度"
                configKey="historian.temperature"
                desc="范围 0 – 2，留空使用模型默认"
                value={draft.historian.temperature}
                placeholder="默认"
                min={0}
                max={2}
                step={0.1}
                presets={[
                  { label: '默认', value: undefined },
                  { label: '0', value: 0 },
                  { label: '0.2', value: 0.2 },
                  { label: '0.5', value: 0.5 }
                ]}
                disabled={controlsDisabled}
                onChange={(temperature) => updateDraft((p) => ({ ...p, historian: { ...p.historian, temperature } }))}
              />
            </div>
          </SectionGroup>
        </div>
      )}

      {/* ═══════════════════════ TAB 2: COMPACTION ═══════════════════════ */}
      {tab === 'compaction' && (
        <div className="space-y-3.5 dsh-tab-enter">
          <SectionGroup title="压缩窗口与触发阈值" subtitle="缓存感知延迟执行，避免频繁击穿前缀缓存">
            <ToggleRow
              label="启用 Magic Context 上下文管理"
              configKey="compaction.enabled"
              reload="restart"
              desc="关闭后进入 Compaction-off 仅知识库模式（保留记忆与搜索，交还原生压缩）"
              checked={draft.compaction.enabled}
              disabled={controlsDisabled}
              onChange={(enabled) => updateDraft((p) => ({ ...p, compaction: { ...p.compaction, enabled } }))}
            />
            <div className="dsh-settings-divider" />
            <NumberInputRow
              label="自动压缩触发阈值"
              configKey="execute_threshold_percentage"
              desc="安全输入窗口占用达到此比例时，强制落地排队中的清理与折叠（范围 20% – 90%）"
              value={draft.compaction.executeThresholdPct}
              unit="%"
              min={20}
              max={90}
              presets={[
                { label: '50%', value: 50 },
                { label: '65%', value: 65 },
                { label: '75%', value: 75 },
                { label: '85%', value: 85 }
              ]}
              perModelMapNotice={perModelSet.has('execute_threshold_percentage')}
              disabled={controlsDisabled}
              onChange={(v) =>
                updateDraft((p) => ({
                  ...p,
                  compaction: { ...p.compaction, executeThresholdPct: v ?? 65 }
                }))
              }
            />
            <div className="dsh-settings-divider" />
            <NumberInputRow
              label="历史分区预算占比"
              configKey="history_budget_percentage"
              desc="可用窗口中分配给 <session-history> 的比例（5% – 50%，默认 15%）"
              value={Math.round(draft.compaction.historyBudgetPct * 100)}
              unit="%"
              min={5}
              max={50}
              presets={[
                { label: '10%', value: 10 },
                { label: '15%', value: 15 },
                { label: '25%', value: 25 },
                { label: '35%', value: 35 }
              ]}
              disabled={controlsDisabled}
              onChange={(pct) =>
                updateDraft((p) => ({
                  ...p,
                  compaction: {
                    ...p.compaction,
                    historyBudgetPct: Number((Math.max(5, Math.min(50, pct ?? 15)) / 100).toFixed(2))
                  }
                }))
              }
            />
            <div className="dsh-settings-divider" />
            <div className="px-3.5 py-2.5 space-y-2">
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[13px] font-medium">前缀缓存有效期假设</span>
                    <KeyBadge name="cache_ttl" />
                    <ReloadBadge mode="live" />
                  </div>
                  <div className="text-[11px] dsh-text-ter mt-0.5">
                    用于状态诊断与缓存倒计时（如 5m / 30m / 1h / never；不触发强制重建）
                  </div>
                </div>
                <input
                  type="text"
                  disabled={controlsDisabled}
                  value={draft.compaction.cacheTtl}
                  onChange={(e) =>
                    updateDraft((p) => ({ ...p, compaction: { ...p.compaction, cacheTtl: e.target.value } }))
                  }
                  placeholder="5m"
                  className="w-24 h-8 rounded-xl px-2.5 text-xs font-mono text-right focus:outline-none disabled:opacity-50"
                  style={{ background: 'var(--dsh-pill-bg)' }}
                />
              </div>
              <div className="flex flex-wrap gap-1">
                {['5m', '30m', '1h', 'never'].map((v) => {
                  const active = draft.compaction.cacheTtl.trim() === v;
                  return (
                    <button
                      key={v}
                      type="button"
                      disabled={controlsDisabled}
                      onClick={() => updateDraft((p) => ({ ...p, compaction: { ...p.compaction, cacheTtl: v } }))}
                      className="px-2 py-0.5 rounded-full text-[11px] font-mono pressable disabled:opacity-50"
                      style={{
                        background: active ? 'var(--dsh-pill-active-bg)' : 'var(--dsh-pill-bg)',
                        color: active ? 'var(--dsh-pill-active-fg)' : 'var(--dsh-text-secondary)'
                      }}
                    >
                      {v}
                    </button>
                  );
                })}
              </div>
              {perModelSet.has('cache_ttl') && (
                <div className="text-[10.5px] dsh-text-ter flex items-center gap-1">
                  <WarningCircle size={12} style={{ color: 'var(--dsh-warn)' }} />
                  <span>当前为按模型映射表，保存仅更新 default 默认项。</span>
                </div>
              )}
            </div>
          </SectionGroup>

          <SectionGroup title="Token 保护与推理保留" subtitle="留空表示使用 Magic Context 自动推导值">
            <NumberInputRow
              label="尾部受保护 Token 下限"
              configKey="protected_tokens"
              desc="免于自动回收的最近上下文绝对 Token 数（4,000 – 1,000,000；留空自动计算）"
              value={draft.compaction.protectedTokens}
              placeholder="自动"
              unit="tok"
              min={4000}
              max={1000000}
              step={1000}
              presets={[
                { label: '自动', value: undefined },
                { label: '12K', value: 12000 },
                { label: '20K', value: 20000 },
                { label: '32K', value: 32000 }
              ]}
              disabled={controlsDisabled}
              onChange={(protectedTokens) =>
                updateDraft((p) => ({ ...p, compaction: { ...p.compaction, protectedTokens } }))
              }
            />
            <div className="dsh-settings-divider" />
            <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-[var(--dsh-hairline)]">
              <NumberInputRow
                label="保留思考链 Token"
                configKey="keep_reasoning_tokens"
                desc="重建时保留的最近推理内容（替代旧版 clear_reasoning_age）"
                value={draft.compaction.keepReasoningTokens}
                placeholder="默认"
                min={0}
                max={1000000}
                step={1000}
                perModelMapNotice={perModelSet.has('keep_reasoning_tokens')}
                disabled={controlsDisabled}
                onChange={(keepReasoningTokens) =>
                  updateDraft((p) => ({ ...p, compaction: { ...p.compaction, keepReasoningTokens } }))
                }
              />
              <NumberInputRow
                label="输出预留 Token"
                configKey="output_reserve"
                desc="从安全输入窗口扣除的输出预留；填 0 禁用预留"
                value={draft.compaction.outputReserve}
                placeholder="自动"
                min={0}
                max={200000}
                step={1024}
                perModelMapNotice={perModelSet.has('output_reserve')}
                disabled={controlsDisabled}
                onChange={(outputReserve) =>
                  updateDraft((p) => ({ ...p, compaction: { ...p.compaction, outputReserve } }))
                }
              />
            </div>
          </SectionGroup>

          <SectionGroup title="触发器与压缩增强">
            <ToggleRow
              label="时间感知标记"
              configKey="temporal_awareness"
              desc="在超 5 分钟间隔的用户消息前注入 <!-- +Xm --> 时间差，并在历史分区附带起止日期"
              checked={draft.compaction.temporalAwareness}
              disabled={controlsDisabled}
              onChange={(temporalAwareness) =>
                updateDraft((p) => ({ ...p, compaction: { ...p.compaction, temporalAwareness } }))
              }
            />
            <div className="dsh-settings-divider" />
            <ToggleRow
              label="Git 提交簇自动触发摘要"
              configKey="commit_cluster_trigger.enabled"
              reload="live"
              desc="检测到连续多个开发提交阶段后，即使上下文压力不高也自动调用 Historian 分区归档"
              checked={draft.compaction.commitClusterTrigger.enabled}
              disabled={controlsDisabled}
              onChange={(enabled) =>
                updateDraft((p) => ({
                  ...p,
                  compaction: {
                    ...p.compaction,
                    commitClusterTrigger: { ...p.compaction.commitClusterTrigger, enabled }
                  }
                }))
              }
            />
            {draft.compaction.commitClusterTrigger.enabled && (
              <>
                <div className="dsh-settings-divider" />
                <NumberInputRow
                  label="最小提交簇数量"
                  configKey="commit_cluster_trigger.min_clusters"
                  reload="live"
                  desc="未摘要尾部累积达到该提交簇数量后触发（最小 1，默认 3）"
                  value={draft.compaction.commitClusterTrigger.minClusters}
                  unit="簇"
                  min={1}
                  max={20}
                  presets={[
                    { label: '2', value: 2 },
                    { label: '3', value: 3 },
                    { label: '5', value: 5 }
                  ]}
                  disabled={controlsDisabled}
                  onChange={(v) =>
                    updateDraft((p) => ({
                      ...p,
                      compaction: {
                        ...p.compaction,
                        commitClusterTrigger: { ...p.compaction.commitClusterTrigger, minClusters: Math.max(1, v ?? 3) }
                      }
                    }))
                  }
                />
              </>
            )}
            <div className="dsh-settings-divider" />
            <ToggleRow
              label="旧对话文本 Caveman 压缩"
              configKey="caveman_text_compression.enabled"
              desc="在执行压缩时对较早的长段对话文本按年龄分级精简（lite → full → ultra），原始文本仍可 ctx_expand 还原"
              checked={draft.compaction.cavemanTextCompression.enabled}
              disabled={controlsDisabled}
              onChange={(enabled) =>
                updateDraft((p) => ({
                  ...p,
                  compaction: {
                    ...p.compaction,
                    cavemanTextCompression: { ...p.compaction.cavemanTextCompression, enabled }
                  }
                }))
              }
            />
            {draft.compaction.cavemanTextCompression.enabled && (
              <>
                <div className="dsh-settings-divider" />
                <NumberInputRow
                  label="触发压缩的最小字符数"
                  configKey="caveman_text_compression.min_chars"
                  desc="短于该字数的消息片段保持原样（100 – 10,000，默认 500）"
                  value={draft.compaction.cavemanTextCompression.minChars}
                  unit="字"
                  min={100}
                  max={10000}
                  step={100}
                  presets={[
                    { label: '300', value: 300 },
                    { label: '500', value: 500 },
                    { label: '1000', value: 1000 }
                  ]}
                  disabled={controlsDisabled}
                  onChange={(v) =>
                    updateDraft((p) => ({
                      ...p,
                      compaction: {
                        ...p.compaction,
                        cavemanTextCompression: { ...p.compaction.cavemanTextCompression, minChars: v ?? 500 }
                      }
                    }))
                  }
                />
              </>
            )}
          </SectionGroup>
        </div>
      )}

      {/* ═══════════════════════ TAB 3: DREAMER ═══════════════════════ */}
      {tab === 'dreamer' && (
        <div className="space-y-3.5 dsh-tab-enter">
          <SectionGroup title="Dreamer 后台记忆整理" subtitle="空闲时自动核验、去重并提炼长期记忆">
            <ToggleRow
              label="启用 Dreamer 定时维护"
              configKey="dreamer.disable"
              reload="live"
              desc="关闭后不会运行定时任务或评估智能便签，原有模型与调度配置仍会保留"
              checked={draft.dreamer.enabled}
              disabled={controlsDisabled}
              onChange={(enabled) =>
                updateDraft((p) => ({
                  ...p,
                  dreamer: {
                    ...p.dreamer,
                    enabled,
                    model: enabled && !p.dreamer.model ? p.historian.model : p.dreamer.model
                  }
                }))
              }
            />
            <div className="dsh-settings-divider" />
            <ToggleRow
              label="注入项目架构文档"
              configKey="dreamer.inject_docs"
              desc="自动将 ARCHITECTURE.md 与 STRUCTURE.md 注入到 <project-docs> 区块（独立于 Dreamer 开关）"
              checked={draft.dreamer.injectDocs}
              disabled={controlsDisabled}
              onChange={(injectDocs) => updateDraft((p) => ({ ...p, dreamer: { ...p.dreamer, injectDocs } }))}
            />
            {draft.dreamer.enabled && (
              <>
                <div className="dsh-settings-divider" />
                <ModelSpecBlock
                  label="Dreamer 模型"
                  configKey="dreamer.pi.model"
                  desc="后台运行无延迟压力，也可使用免费或本地模型"
                  model={draft.dreamer.model}
                  thinkingLevel={draft.dreamer.thinkingLevel}
                  fallbackModels={draft.dreamer.fallbackModels}
                  selectableModels={selectableModels}
                  placeholder="provider/model-id（留空可复用 Historian 模型）"
                  disabled={controlsDisabled}
                  onChangeModel={(model) => updateDraft((p) => ({ ...p, dreamer: { ...p.dreamer, model } }))}
                  onChangeThinking={(thinkingLevel) =>
                    updateDraft((p) => ({ ...p, dreamer: { ...p.dreamer, thinkingLevel } }))
                  }
                  onChangeFallbacks={(fallbackModels) =>
                    updateDraft((p) => ({ ...p, dreamer: { ...p.dreamer, fallbackModels } }))
                  }
                />
                <div className="dsh-settings-divider" />
                <NumberInputRow
                  label="Dreamer 最大输出 Token"
                  configKey="dreamer.maxTokens"
                  reload="live"
                  desc="可选，限制单次 Dreamer 子会话最大输出长度"
                  value={draft.dreamer.maxTokens}
                  placeholder="默认"
                  min={512}
                  max={128000}
                  step={512}
                  disabled={controlsDisabled}
                  onChange={(maxTokens) => updateDraft((p) => ({ ...p, dreamer: { ...p.dreamer, maxTokens } }))}
                />
              </>
            )}
          </SectionGroup>

          <SectionGroup
            title="定时维护任务调度"
            subtitle={`已启用 ${enabledDreamerTaskCount} / ${MAGIC_CONTEXT_DREAMER_TASK_IDS.length} 项（Cron 均支持热生效）`}
          >
            {DREAMER_TASK_META.map((meta, idx) => {
              const taskCfg = draft.dreamer.tasks[meta.id] ?? { schedule: DEFAULT_DREAMER_TASK_SCHEDULES[meta.id] };
              const taskEnabled = Boolean(taskCfg.schedule.trim());
              return (
                <React.Fragment key={meta.id}>
                  {idx > 0 && <div className="dsh-settings-divider" />}
                  <div className="px-3.5 py-2.5 space-y-2">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[12.5px] font-semibold">{meta.title}</span>
                          <KeyBadge name={meta.id} />
                          {meta.privacy && (
                            <span
                              className="px-1.5 py-[1px] rounded-full text-[9.5px] font-medium"
                              style={{
                                background: 'color-mix(in srgb, var(--dsh-warn) 14%, transparent)',
                                color: 'var(--dsh-warn)'
                              }}
                            >
                              隐私敏感
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] dsh-text-ter mt-0.5 leading-relaxed">{meta.desc}</div>
                      </div>
                      <button
                        type="button"
                        disabled={controlsDisabled}
                        onClick={() => {
                          const nextSchedule = taskEnabled
                            ? ''
                            : DEFAULT_DREAMER_TASK_SCHEDULES[meta.id] || meta.fallbackSchedule;
                          updateDraft((p) => ({
                            ...p,
                            dreamer: {
                              ...p.dreamer,
                              tasks: {
                                ...p.dreamer.tasks,
                                [meta.id]: { ...taskCfg, schedule: nextSchedule }
                              }
                            }
                          }));
                        }}
                        className="pressable shrink-0 disabled:opacity-50"
                        title={taskEnabled ? '关闭此任务定时调度' : '开启此任务定时调度'}
                      >
                        <ToggleSwitch on={taskEnabled} />
                      </button>
                    </div>

                    {taskEnabled && (
                      <div className="flex items-center gap-2 flex-wrap pl-0.5">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[10.5px] dsh-text-ter">Cron</span>
                          <input
                            type="text"
                            disabled={controlsDisabled}
                            value={taskCfg.schedule}
                            onChange={(e) =>
                              updateDraft((p) => ({
                                ...p,
                                dreamer: {
                                  ...p.dreamer,
                                  tasks: {
                                    ...p.dreamer.tasks,
                                    [meta.id]: { ...taskCfg, schedule: e.target.value }
                                  }
                                }
                              }))
                            }
                            placeholder={meta.fallbackSchedule}
                            className="w-32 h-7 rounded-lg px-2 text-[11px] font-mono focus:outline-none disabled:opacity-50"
                            style={{ background: 'var(--dsh-pill-bg)' }}
                          />
                        </div>

                        {meta.extraField === 'recencyDays' && (
                          <div className="flex items-center gap-1.5">
                            <span className="text-[10.5px] dsh-text-ter">回溯天数</span>
                            <input
                              type="number"
                              disabled={controlsDisabled}
                              min={1}
                              max={3650}
                              value={taskCfg.recencyDays ?? 30}
                              onChange={(e) => {
                                const n = Number(e.target.value);
                                if (!Number.isFinite(n)) return;
                                updateDraft((p) => ({
                                  ...p,
                                  dreamer: {
                                    ...p.dreamer,
                                    tasks: {
                                      ...p.dreamer.tasks,
                                      [meta.id]: { ...taskCfg, recencyDays: Math.max(1, Math.round(n)) }
                                    }
                                  }
                                }));
                              }}
                              className="w-16 h-7 rounded-lg px-2 text-[11px] font-mono text-right focus:outline-none disabled:opacity-50"
                              style={{ background: 'var(--dsh-pill-bg)' }}
                            />
                            <span className="text-[10.5px] dsh-text-ter">天</span>
                          </div>
                        )}

                        {meta.extraField === 'maxTokens' && (
                          <div className="flex items-center gap-1.5">
                            <span className="text-[10.5px] dsh-text-ter">文档预算</span>
                            <input
                              type="number"
                              disabled={controlsDisabled}
                              min={1000}
                              max={100000}
                              step={1000}
                              value={taskCfg.maxTokens ?? 12000}
                              onChange={(e) => {
                                const n = Number(e.target.value);
                                if (!Number.isFinite(n)) return;
                                updateDraft((p) => ({
                                  ...p,
                                  dreamer: {
                                    ...p.dreamer,
                                    tasks: {
                                      ...p.dreamer.tasks,
                                      [meta.id]: { ...taskCfg, maxTokens: Math.max(1000, Math.round(n)) }
                                    }
                                  }
                                }));
                              }}
                              className="w-20 h-7 rounded-lg px-2 text-[11px] font-mono text-right focus:outline-none disabled:opacity-50"
                              style={{ background: 'var(--dsh-pill-bg)' }}
                            />
                            <span className="text-[10.5px] dsh-text-ter">tok</span>
                          </div>
                        )}

                        {meta.extraField === 'promotionThreshold' && (
                          <div className="flex items-center gap-1.5">
                            <span className="text-[10.5px] dsh-text-ter">晋升阈值</span>
                            <input
                              type="number"
                              disabled={controlsDisabled}
                              min={2}
                              max={20}
                              value={taskCfg.promotionThreshold ?? (meta.id === 'promote-primers' ? 2 : 3)}
                              onChange={(e) => {
                                const n = Number(e.target.value);
                                if (!Number.isFinite(n)) return;
                                updateDraft((p) => ({
                                  ...p,
                                  dreamer: {
                                    ...p.dreamer,
                                    tasks: {
                                      ...p.dreamer.tasks,
                                      [meta.id]: { ...taskCfg, promotionThreshold: Math.max(2, Math.min(20, Math.round(n))) }
                                    }
                                  }
                                }));
                              }}
                              className="w-14 h-7 rounded-lg px-2 text-[11px] font-mono text-right focus:outline-none disabled:opacity-50"
                              style={{ background: 'var(--dsh-pill-bg)' }}
                            />
                            <span className="text-[10.5px] dsh-text-ter">次</span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </React.Fragment>
              );
            })}
          </SectionGroup>
        </div>
      )}

      {/* ═══════════════════════ TAB 4: MEMORY, EMBEDDING & RERANK ═══════════════════════ */}
      {tab === 'memory' && (
        <div className="space-y-3.5 dsh-tab-enter">
          <SectionGroup title="跨会话项目记忆" subtitle="基于 Git 根目录隔离，跨会话共享架构与约定">
            <ToggleRow
              label="启用跨会话记忆"
              configKey="memory.enabled"
              desc="关闭后隐藏 ctx_memory 工具，停止注入 <project-memory> 与记忆类 Dreamer 任务"
              checked={draft.memory.enabled}
              disabled={controlsDisabled}
              onChange={(enabled) => updateDraft((p) => ({ ...p, memory: { ...p.memory, enabled } }))}
            />
            <div className="dsh-settings-divider" />
            <ToggleRow
              label="自动晋升会话事实为记忆"
              configKey="memory.auto_promote"
              reload="live"
              desc="Historian 摘要完成后自动将高价值事实写入项目记忆库"
              checked={draft.memory.autoPromote}
              disabled={controlsDisabled || !draft.memory.enabled}
              onChange={(autoPromote) => updateDraft((p) => ({ ...p, memory: { ...p.memory, autoPromote } }))}
            />
            <div className="dsh-settings-divider" />
            <NumberInputRow
              label="记忆注入 Token 预算"
              configKey="memory.injection_budget_tokens"
              desc="新会话开始时注入 <project-memory> 的最大 Token 配额（500 – 20,000，默认 4,000）"
              value={draft.memory.injectionBudgetTokens}
              unit="tok"
              min={500}
              max={20000}
              step={500}
              presets={[
                { label: '2000', value: 2000 },
                { label: '4000', value: 4000 },
                { label: '8000', value: 8000 },
                { label: '12000', value: 12000 }
              ]}
              disabled={controlsDisabled || !draft.memory.enabled}
              onChange={(v) =>
                updateDraft((p) => ({
                  ...p,
                  memory: { ...p.memory, injectionBudgetTokens: v ?? 4000 }
                }))
              }
            />
          </SectionGroup>

          <SectionGroup title="自动联想、Git 索引与智能便签">
            <ToggleRow
              label="每轮自动检索提示"
              configKey="memory.auto_search.enabled"
              desc="发送用户消息时后台执行 ctx_search，命中高相关片段时附加轻量 <ctx-search-hint>"
              checked={draft.memory.autoSearch.enabled}
              disabled={controlsDisabled}
              onChange={(enabled) =>
                updateDraft((p) => ({
                  ...p,
                  memory: { ...p.memory, autoSearch: { ...p.memory.autoSearch, enabled } }
                }))
              }
            />
            {draft.memory.autoSearch.enabled && (
              <>
                <div className="dsh-settings-divider" />
                <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-[var(--dsh-hairline)]">
                  <NumberInputRow
                    label="相似度阈值"
                    configKey="score_threshold"
                    desc="0.30 – 0.95，默认 0.60"
                    value={draft.memory.autoSearch.scoreThreshold}
                    min={0.3}
                    max={0.95}
                    step={0.05}
                    disabled={controlsDisabled}
                    onChange={(v) =>
                      updateDraft((p) => ({
                        ...p,
                        memory: { ...p.memory, autoSearch: { ...p.memory.autoSearch, scoreThreshold: v ?? 0.6 } }
                      }))
                    }
                  />
                  <NumberInputRow
                    label="最小提示词字数"
                    configKey="min_prompt_chars"
                    desc="短于该字数不触发（5 – 500）"
                    value={draft.memory.autoSearch.minPromptChars}
                    unit="字"
                    min={5}
                    max={500}
                    disabled={controlsDisabled}
                    onChange={(v) =>
                      updateDraft((p) => ({
                        ...p,
                        memory: { ...p.memory, autoSearch: { ...p.memory.autoSearch, minPromptChars: v ?? 20 } }
                      }))
                    }
                  />
                </div>
              </>
            )}
            <div className="dsh-settings-divider" />
            <ToggleRow
              label="索引 Git 提交历史"
              configKey="memory.git_commit_indexing.enabled"
              reload="live"
              desc="索引当前仓库 HEAD 非合并提交，使 ctx_search 支持语义检索提交记录"
              checked={draft.memory.gitCommitIndexing.enabled}
              disabled={controlsDisabled}
              onChange={(enabled) =>
                updateDraft((p) => ({
                  ...p,
                  memory: { ...p.memory, gitCommitIndexing: { ...p.memory.gitCommitIndexing, enabled } }
                }))
              }
            />
            {draft.memory.gitCommitIndexing.enabled && (
              <>
                <div className="dsh-settings-divider" />
                <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-[var(--dsh-hairline)]">
                  <NumberInputRow
                    label="索引时间窗口"
                    configKey="since_days"
                    reload="live"
                    desc="7 – 3650 天（默认 365）"
                    value={draft.memory.gitCommitIndexing.sinceDays}
                    unit="天"
                    min={7}
                    max={3650}
                    disabled={controlsDisabled}
                    onChange={(v) =>
                      updateDraft((p) => ({
                        ...p,
                        memory: { ...p.memory, gitCommitIndexing: { ...p.memory.gitCommitIndexing, sinceDays: v ?? 365 } }
                      }))
                    }
                  />
                  <NumberInputRow
                    label="最大索引提交数"
                    configKey="max_commits"
                    reload="live"
                    desc="100 – 20,000（默认 2,000）"
                    value={draft.memory.gitCommitIndexing.maxCommits}
                    unit="条"
                    min={100}
                    max={20000}
                    step={100}
                    disabled={controlsDisabled}
                    onChange={(v) =>
                      updateDraft((p) => ({
                        ...p,
                        memory: { ...p.memory, gitCommitIndexing: { ...p.memory.gitCommitIndexing, maxCommits: v ?? 2000 } }
                      }))
                    }
                  />
                </div>
              </>
            )}
            <div className="dsh-settings-divider" />
            <ToggleRow
              label="智能条件便签"
              configKey="smart_notes.enabled"
              desc="允许 Agent 通过 ctx_note 创建带触发条件的提醒便签（依赖 Dreamer 运行）"
              checked={draft.smartNotes.enabled}
              disabled={controlsDisabled}
              onChange={(enabled) => updateDraft((p) => ({ ...p, smartNotes: { ...p.smartNotes, enabled } }))}
            />
          </SectionGroup>

          <SectionGroup title="向量嵌入 (Embedding)" subtitle="变更模型或量化精度后会触发重新嵌入">
            <SegmentedRow<MagicContextEmbeddingProvider>
              label="嵌入服务提供方"
              configKey="embedding.provider"
              reload="restart"
              value={draft.embedding.provider}
              disabled={controlsDisabled}
              options={[
                { value: 'local', label: '本地 ONNX' },
                { value: 'openai-compatible', label: '远程 API' },
                { value: 'synapse', label: 'Synapse' },
                { value: 'off', label: '关闭 (仅 BM25)' }
              ]}
              onChange={(provider) => updateDraft((p) => ({ ...p, embedding: { ...p.embedding, provider } }))}
            />

            {draft.embedding.provider === 'local' && (
              <>
                <div className="dsh-settings-divider" />
                <div className="px-3.5 py-2.5 space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[13px] font-medium">本地嵌入模型</span>
                      <KeyBadge name="embedding.model" />
                    </div>
                    <span className="text-[11px] dsh-text-ter">留空使用 Xenova/all-MiniLM-L6-v2</span>
                  </div>
                  <input
                    type="text"
                    disabled={controlsDisabled}
                    value={draft.embedding.model}
                    onChange={(e) => updateDraft((p) => ({ ...p, embedding: { ...p.embedding, model: e.target.value } }))}
                    placeholder="Xenova/all-MiniLM-L6-v2"
                    className="w-full h-9 rounded-xl px-2.5 text-xs font-mono focus:outline-none disabled:opacity-50"
                    style={{ background: 'var(--dsh-pill-bg)' }}
                  />
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      disabled={controlsDisabled}
                      onClick={() =>
                        updateDraft((p) => ({
                          ...p,
                          embedding: { ...p.embedding, model: '', localDtype: '' }
                        }))
                      }
                      className="px-2 py-0.5 rounded-full text-[11px] pressable"
                      style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
                    >
                      默认轻量 (all-MiniLM-L6-v2)
                    </button>
                    <button
                      type="button"
                      disabled={controlsDisabled}
                      onClick={() =>
                        updateDraft((p) => ({
                          ...p,
                          embedding: {
                            ...p.embedding,
                            model: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
                            localDtype: 'q8'
                          }
                        }))
                      }
                      className="px-2 py-0.5 rounded-full text-[11px] pressable"
                      style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-accent)' }}
                    >
                      中英多语言推荐 (Multilingual + q8)
                    </button>
                  </div>
                </div>
                <div className="dsh-settings-divider" />
                <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-[var(--dsh-hairline)]">
                  <SegmentedRow<MagicContextLocalRuntime>
                    label="本地运行时"
                    configKey="local_runtime"
                    value={draft.embedding.localRuntime}
                    disabled={controlsDisabled}
                    options={[
                      { value: 'auto', label: '自动' },
                      { value: 'native', label: 'Native' },
                      { value: 'wasm', label: 'WASM' }
                    ]}
                    onChange={(localRuntime) =>
                      updateDraft((p) => ({ ...p, embedding: { ...p.embedding, localRuntime } }))
                    }
                  />
                  <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium flex items-center gap-1.5">
                        <span>量化精度</span>
                        <KeyBadge name="local_dtype" />
                      </div>
                      <div className="text-[10.5px] dsh-text-ter mt-0.5">多语言模型推荐 q8 省内存</div>
                    </div>
                    <select
                      disabled={controlsDisabled}
                      value={draft.embedding.localDtype}
                      onChange={(e) =>
                        updateDraft((p) => ({
                          ...p,
                          embedding: { ...p.embedding, localDtype: e.target.value as MagicContextLocalDtype | '' }
                        }))
                      }
                      className="h-8 rounded-xl px-2 text-xs font-mono focus:outline-none disabled:opacity-50"
                      style={{ background: 'var(--dsh-pill-bg)' }}
                    >
                      <option value="">默认 (fp32)</option>
                      {MAGIC_CONTEXT_LOCAL_DTYPES.map((d) => (
                        <option key={d} value={d}>
                          {d}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </>
            )}

            {draft.embedding.provider === 'openai-compatible' && (
              <>
                <div className="dsh-settings-divider" />
                <div className="px-3.5 py-3 space-y-2.5">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <label className="text-xs font-medium">Endpoint URL</label>
                      <input
                        type="text"
                        disabled={controlsDisabled}
                        value={draft.embedding.endpoint}
                        onChange={(e) =>
                          updateDraft((p) => ({ ...p, embedding: { ...p.embedding, endpoint: e.target.value } }))
                        }
                        placeholder="https://api.openai.com/v1"
                        className="w-full h-9 rounded-xl px-2.5 text-xs font-mono focus:outline-none disabled:opacity-50"
                        style={{ background: 'var(--dsh-pill-bg)' }}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium">Embedding 模型名称</label>
                      <input
                        type="text"
                        disabled={controlsDisabled}
                        value={draft.embedding.model}
                        onChange={(e) =>
                          updateDraft((p) => ({ ...p, embedding: { ...p.embedding, model: e.target.value } }))
                        }
                        placeholder="text-embedding-3-small"
                        className="w-full h-9 rounded-xl px-2.5 text-xs font-mono focus:outline-none disabled:opacity-50"
                        style={{ background: 'var(--dsh-pill-bg)' }}
                      />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium">API Key（可选，支持 {'{env:OPENAI_API_KEY}'}）</label>
                    <div className="relative">
                      <input
                        type={showEmbKey ? 'text' : 'password'}
                        disabled={controlsDisabled}
                        value={draft.embedding.apiKey}
                        onChange={(e) =>
                          updateDraft((p) => ({ ...p, embedding: { ...p.embedding, apiKey: e.target.value } }))
                        }
                        placeholder="{env:OPENAI_API_KEY}"
                        className="w-full h-9 rounded-xl pl-2.5 pr-9 text-xs font-mono focus:outline-none disabled:opacity-50"
                        style={{ background: 'var(--dsh-pill-bg)' }}
                      />
                      <button
                        type="button"
                        onClick={() => setShowEmbKey((v) => !v)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 dsh-text-ter hover:text-[var(--dsh-text)]"
                      >
                        {showEmbKey ? <EyeSlash size={14} /> : <Eye size={14} />}
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <label className="text-xs font-medium">输出维度 dimensions（可选）</label>
                      <input
                        type="number"
                        disabled={controlsDisabled}
                        min={1}
                        max={8192}
                        value={draft.embedding.dimensions ?? ''}
                        placeholder="模型默认"
                        onChange={(e) => {
                          const raw = e.target.value.trim();
                          updateDraft((p) => ({
                            ...p,
                            embedding: { ...p.embedding, dimensions: raw ? Number(raw) : undefined }
                          }));
                        }}
                        className="w-full h-9 rounded-xl px-2.5 text-xs font-mono focus:outline-none disabled:opacity-50"
                        style={{ background: 'var(--dsh-pill-bg)' }}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium">最大分块 Token（可选）</label>
                      <input
                        type="number"
                        disabled={controlsDisabled}
                        min={64}
                        max={32768}
                        value={draft.embedding.maxInputTokens ?? ''}
                        placeholder="默认 512"
                        onChange={(e) => {
                          const raw = e.target.value.trim();
                          updateDraft((p) => ({
                            ...p,
                            embedding: { ...p.embedding, maxInputTokens: raw ? Number(raw) : undefined }
                          }));
                        }}
                        className="w-full h-9 rounded-xl px-2.5 text-xs font-mono focus:outline-none disabled:opacity-50"
                        style={{ background: 'var(--dsh-pill-bg)' }}
                      />
                    </div>
                  </div>
                </div>
              </>
            )}

            {draft.embedding.provider === 'synapse' && (
              <>
                <div className="dsh-settings-divider" />
                <SegmentedRow<MagicContextEmbeddingFallbackProvider | ''>
                  label="Synapse 不可用时回退"
                  configKey="embedding.fallback_provider"
                  value={draft.embedding.fallbackProvider}
                  disabled={controlsDisabled}
                  options={[
                    { value: 'local', label: '本地 ONNX' },
                    { value: 'openai-compatible', label: '远程 API' },
                    { value: 'off', label: '关闭' }
                  ]}
                  onChange={(fallbackProvider) =>
                    updateDraft((p) => ({ ...p, embedding: { ...p.embedding, fallbackProvider } }))
                  }
                />
              </>
            )}
          </SectionGroup>

          <SectionGroup title="搜索重排 (Rerank)" subtitle="仅用于显式 ctx_search，自动联想不调用">
            <SegmentedRow<MagicContextRerankProvider>
              label="重排引擎"
              configKey="rerank.provider"
              reload="restart"
              value={draft.rerank.provider}
              disabled={controlsDisabled}
              options={[
                { value: 'synapse', label: 'Synapse (默认)' },
                { value: 'remote', label: '远程 Rerank API' },
                { value: 'off', label: '关闭' }
              ]}
              onChange={(provider) => updateDraft((p) => ({ ...p, rerank: { ...p.rerank, provider } }))}
            />
            {draft.rerank.provider === 'remote' && (
              <>
                <div className="dsh-settings-divider" />
                <div className="px-3.5 py-3 space-y-2.5">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <label className="text-xs font-medium">Endpoint URL（TEI 可加 tei+ 前缀）</label>
                      <input
                        type="text"
                        disabled={controlsDisabled}
                        value={draft.rerank.endpoint}
                        onChange={(e) => updateDraft((p) => ({ ...p, rerank: { ...p.rerank, endpoint: e.target.value } }))}
                        placeholder="https://api.cohere.com/v2"
                        className="w-full h-9 rounded-xl px-2.5 text-xs font-mono focus:outline-none disabled:opacity-50"
                        style={{ background: 'var(--dsh-pill-bg)' }}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium">Rerank 模型</label>
                      <input
                        type="text"
                        disabled={controlsDisabled}
                        value={draft.rerank.model}
                        onChange={(e) => updateDraft((p) => ({ ...p, rerank: { ...p.rerank, model: e.target.value } }))}
                        placeholder="rerank-v3.5"
                        className="w-full h-9 rounded-xl px-2.5 text-xs font-mono focus:outline-none disabled:opacity-50"
                        style={{ background: 'var(--dsh-pill-bg)' }}
                      />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium">API Key（可选，支持 {'{env:RERANK_API_KEY}'}）</label>
                    <div className="relative">
                      <input
                        type={showRerankKey ? 'text' : 'password'}
                        disabled={controlsDisabled}
                        value={draft.rerank.apiKey}
                        onChange={(e) => updateDraft((p) => ({ ...p, rerank: { ...p.rerank, apiKey: e.target.value } }))}
                        placeholder="{env:RERANK_API_KEY}"
                        className="w-full h-9 rounded-xl pl-2.5 pr-9 text-xs font-mono focus:outline-none disabled:opacity-50"
                        style={{ background: 'var(--dsh-pill-bg)' }}
                      />
                      <button
                        type="button"
                        onClick={() => setShowRerankKey((v) => !v)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 dsh-text-ter hover:text-[var(--dsh-text)]"
                      >
                        {showRerankKey ? <EyeSlash size={14} /> : <Eye size={14} />}
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <label className="text-xs font-medium">超时 (ms, 50 – 15000)</label>
                      <input
                        type="number"
                        disabled={controlsDisabled}
                        min={50}
                        max={15000}
                        value={draft.rerank.timeoutMs}
                        onChange={(e) =>
                          updateDraft((p) => ({ ...p, rerank: { ...p.rerank, timeoutMs: Number(e.target.value) || 1500 } }))
                        }
                        className="w-full h-9 rounded-xl px-2.5 text-xs font-mono focus:outline-none disabled:opacity-50"
                        style={{ background: 'var(--dsh-pill-bg)' }}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium">候选重排上限 top_n (1 – 20)</label>
                      <input
                        type="number"
                        disabled={controlsDisabled}
                        min={1}
                        max={20}
                        value={draft.rerank.topN}
                        onChange={(e) =>
                          updateDraft((p) => ({ ...p, rerank: { ...p.rerank, topN: Number(e.target.value) || 20 } }))
                        }
                        className="w-full h-9 rounded-xl px-2.5 text-xs font-mono focus:outline-none disabled:opacity-50"
                        style={{ background: 'var(--dsh-pill-bg)' }}
                      />
                    </div>
                  </div>
                </div>
              </>
            )}
          </SectionGroup>
        </div>
      )}

      {/* ═══════════════════════ TAB 5: SYSTEM & PI ═══════════════════════ */}
      {tab === 'system' && (
        <div className="space-y-3.5 dsh-tab-enter">
          <SectionGroup title="提示词与语言">
            <div className="px-3.5 py-2.5 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[13px] font-medium">生成摘要与记忆语言</span>
                    <KeyBadge name="language" />
                  </div>
                  <div className="text-[11px] dsh-text-ter mt-0.5">
                    2 位 ISO 639-1 语言码（如 zh / en / ja）；留空则跟随对话语言自动镜像
                  </div>
                </div>
                <input
                  type="text"
                  disabled={controlsDisabled}
                  value={draft.language}
                  onChange={(e) => updateDraft((p) => ({ ...p, language: e.target.value }))}
                  placeholder="自动"
                  className="w-20 h-8 rounded-xl px-2.5 text-xs font-mono text-center focus:outline-none disabled:opacity-50"
                  style={{ background: 'var(--dsh-pill-bg)' }}
                />
              </div>
              <div className="flex flex-wrap gap-1">
                {[
                  { label: '自动镜像', val: '' },
                  { label: '中文 (zh)', val: 'zh' },
                  { label: 'English (en)', val: 'en' },
                  { label: '日本語 (ja)', val: 'ja' }
                ].map((opt) => {
                  const active = draft.language.trim() === opt.val;
                  return (
                    <button
                      key={opt.label}
                      type="button"
                      disabled={controlsDisabled}
                      onClick={() => updateDraft((p) => ({ ...p, language: opt.val }))}
                      className="px-2 py-0.5 rounded-full text-[11px] pressable disabled:opacity-50"
                      style={{
                        background: active ? 'var(--dsh-pill-active-bg)' : 'var(--dsh-pill-bg)',
                        color: active ? 'var(--dsh-pill-active-fg)' : 'var(--dsh-text-secondary)'
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="dsh-settings-divider" />
            <SegmentedRow<MagicContextPromptSurface>
              label="内置提示词与工具描述档位"
              configKey="prompt_surface.default"
              reload="restart"
              desc="full 为完整引导，light 为精简低 Token 描述"
              value={draft.promptSurface.defaultPreset}
              disabled={controlsDisabled}
              options={[
                { value: 'full', label: '完整 (full)' },
                { value: 'light', label: '精简 (light)' }
              ]}
              onChange={(defaultPreset) => updateDraft((p) => ({ ...p, promptSurface: { defaultPreset } }))}
            />
            <div className="dsh-settings-divider" />
            <ToggleRow
              label="注入系统提示词引导"
              configKey="system_prompt_injection.enabled"
              desc="向主代理系统提示注入 Magic Context 引导与文档区块"
              checked={draft.systemPromptInjection.enabled}
              disabled={controlsDisabled}
              onChange={(enabled) =>
                updateDraft((p) => ({
                  ...p,
                  systemPromptInjection: { ...p.systemPromptInjection, enabled }
                }))
              }
            />
            {draft.systemPromptInjection.enabled && (
              <>
                <div className="dsh-settings-divider" />
                <div className="px-3.5 py-2.5 space-y-1.5">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-medium">跳过注入标记</span>
                    <KeyBadge name="skip_signatures" />
                  </div>
                  <div className="text-[10.5px] dsh-text-ter">
                    每行一个特征字符串；子代理系统提示包含任意一项时自动跳过注入
                  </div>
                  <textarea
                    rows={2}
                    disabled={controlsDisabled}
                    value={skipSigDraft}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSkipSigDraft(val);
                      updateDraft((p) => ({
                        ...p,
                        systemPromptInjection: {
                          ...p.systemPromptInjection,
                          skipSignatures: val
                            .split(/\r?\n/)
                            .map((x) => x.trim())
                            .filter(Boolean)
                        }
                      }));
                    }}
                    className="w-full rounded-xl p-2.5 text-xs font-mono focus:outline-none resize-none disabled:opacity-50"
                    style={{ background: 'var(--dsh-pill-bg)' }}
                  />
                </div>
              </>
            )}
          </SectionGroup>

          <SectionGroup title="Pi 专属扩展与通知">
            <ToggleRow
              label="启用 Pi 内建 todowrite 工具"
              configKey="todowrite.enabled"
              reload="restart"
              desc="注册 Magic Context 的任务列表工具与 /todos 命令（需重新加载 Pi 会话）"
              checked={draft.todowrite.enabled}
              disabled={controlsDisabled}
              onChange={(enabled) => updateDraft((p) => ({ ...p, todowrite: { ...p.todowrite, enabled } }))}
            />
            {draft.todowrite.enabled && (
              <>
                <div className="dsh-settings-divider" />
                <ToggleRow
                  label="显示持久任务浮层"
                  configKey="todowrite.overlay"
                  desc="存在进行中任务时在 Pi TUI 编辑器上方常驻展示进度"
                  checked={draft.todowrite.overlay}
                  disabled={controlsDisabled}
                  onChange={(overlay) => updateDraft((p) => ({ ...p, todowrite: { ...p.todowrite, overlay } }))}
                />
              </>
            )}
            <div className="dsh-settings-divider" />
            <NumberInputRow
              label="通知 Toast 显示时长"
              configKey="toast_duration_ms"
              reload="live"
              desc="0 表示关闭 Magic Context 通知提示（0 – 60,000 ms，默认 5,000）"
              value={draft.toastDurationMs}
              unit="ms"
              min={0}
              max={60000}
              step={1000}
              presets={[
                { label: '关闭 (0)', value: 0 },
                { label: '3000', value: 3000 },
                { label: '5000', value: 5000 },
                { label: '12000', value: 12000 }
              ]}
              disabled={controlsDisabled}
              onChange={(v) => updateDraft((p) => ({ ...p, toastDurationMs: v ?? 5000 }))}
            />
          </SectionGroup>

          <SectionGroup title="存储、安全与调试">
            <ToggleRow
              label="允许在 $HOME 目录启用项目记忆"
              configKey="allow_home_project"
              desc="默认关闭；仅当需要直接在用户主目录进行日常对话并保留记忆时开启"
              checked={draft.allowHomeProject}
              disabled={controlsDisabled}
              onChange={(allowHomeProject) => updateDraft((p) => ({ ...p, allowHomeProject }))}
            />
            <div className="dsh-settings-divider" />
            <ToggleRow
              label="存储异常时显式阻断（Fail-Closed）"
              configKey="fail_closed_blocking"
              desc="数据库版本不兼容或损坏时显式报错提示修复，避免静默退化导致双重压缩"
              checked={draft.failClosedBlocking}
              disabled={controlsDisabled}
              onChange={(failClosedBlocking) => updateDraft((p) => ({ ...p, failClosedBlocking }))}
            />
            <div className="dsh-settings-divider" />
            <ToggleRow
              label="强制私有目录权限 (0700 / 0600)"
              configKey="storage.enforce_private_permissions"
              desc="启动时确保 context.db 仅对当前 Unix 用户可读"
              checked={draft.storage.enforcePrivatePermissions}
              disabled={controlsDisabled}
              onChange={(enforcePrivatePermissions) =>
                updateDraft((p) => ({ ...p, storage: { enforcePrivatePermissions } }))
              }
            />
            <div className="dsh-settings-divider" />
            <ToggleRow
              label="插件自动检查更新"
              configKey="auto_update"
              desc="允许 @cortexkit/pi-magic-context 检查 npm 新版本"
              checked={draft.autoUpdate}
              disabled={controlsDisabled}
              onChange={(autoUpdate) => updateDraft((p) => ({ ...p, autoUpdate }))}
            />
            <div className="dsh-settings-divider" />
            <ToggleRow
              label="保留隐藏子代理会话（调试用）"
              configKey="keep_subagents"
              reload="restart"
              desc="保留 Historian / Dreamer 子会话用于排查问题，正常使用建议关闭"
              checked={draft.keepSubagents}
              disabled={controlsDisabled}
              onChange={(keepSubagents) => updateDraft((p) => ({ ...p, keepSubagents }))}
            />
            <div className="dsh-settings-divider" />
            <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-[var(--dsh-hairline)]">
              <NumberInputRow
                label="SQLite 页缓存"
                configKey="sqlite.cache_size_mb"
                desc="2 – 2048 MB（默认 64）"
                value={draft.sqlite.cacheSizeMb}
                unit="MB"
                min={2}
                max={2048}
                disabled={controlsDisabled}
                onChange={(v) => updateDraft((p) => ({ ...p, sqlite: { ...p.sqlite, cacheSizeMb: v ?? 64 } }))}
              />
              <NumberInputRow
                label="SQLite 内存映射"
                configKey="sqlite.mmap_size_mb"
                desc="0 为关闭，最大 8192 MB"
                value={draft.sqlite.mmapSizeMb}
                unit="MB"
                min={0}
                max={8192}
                disabled={controlsDisabled}
                onChange={(v) => updateDraft((p) => ({ ...p, sqlite: { ...p.sqlite, mmapSizeMb: v ?? 0 } }))}
              />
            </div>
          </SectionGroup>
        </div>
      )}

      {/* ═══════════════════════ TAB 6: RAW JSONC ═══════════════════════ */}
      {tab === 'jsonc' && (
        <div className="space-y-3 dsh-tab-enter">
          <SectionGroup
            title="magic-context.jsonc 源码编辑"
            subtitle="支持 profiles、单模型映射、expand_tools、protected_tools 等全部高级字段"
            rightSlot={
              <button
                type="button"
                disabled={!rawValidation.ok}
                onClick={() => {
                  if (rawValidation.ok) setRawJsoncDraft(rawValidation.formatted);
                }}
                className="text-[11px] font-medium pressable disabled:opacity-40"
                style={{ color: 'var(--dsh-accent)' }}
              >
                格式化 JSON
              </button>
            }
          >
            <div className="p-3 space-y-2">
              <textarea
                rows={18}
                spellCheck={false}
                disabled={controlsDisabled}
                value={rawJsoncDraft}
                onChange={(e) => setRawJsoncDraft(e.target.value)}
                className="w-full rounded-xl p-3 text-[11.5px] leading-relaxed font-mono focus:outline-none quiet-scroll resize-y disabled:opacity-50"
                style={{
                  background: 'var(--dsh-code-bg)',
                  border: `1px solid ${rawValidation.ok ? 'var(--dsh-hairline)' : 'var(--dsh-err)'}`
                }}
              />
              <div className="flex items-center justify-between gap-2 text-[11px]">
                {rawValidation.ok ? (
                  <span style={{ color: 'var(--dsh-ok)' }}>JSONC 语法校验通过</span>
                ) : (
                  <span className="truncate" style={{ color: 'var(--dsh-err)' }}>
                    语法错误：{rawValidation.error}
                  </span>
                )}
                <span className="dsh-text-ter shrink-0">支持 //、/* */ 注释与尾逗号</span>
              </div>
            </div>
          </SectionGroup>
        </div>
      )}

      {/* 3. Unified Sticky/Footer Action Bar */}
      <div className="dsh-glass-card rounded-[14px] p-3 space-y-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5">
            {tab !== 'jsonc' ? (
              <>
                {isDirty && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      setDraft(cloneMagicContextSettings(serverBaseline));
                      setSkipSigDraft(serverBaseline.systemPromptInjection.skipSignatures.join('\n'));
                    }}
                    className="dsh-key-btn h-9 px-3 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <ArrowCounterClockwise size={13} />
                    <span>撤销更改</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={controlsDisabled}
                  onClick={() => {
                    const def = createDefaultMagicContextSettings();
                    def.historian.model = draft.historian.model;
                    def.dreamer.model = draft.dreamer.model;
                    setDraft(def);
                    setSkipSigDraft(def.systemPromptInjection.skipSignatures.join('\n'));
                  }}
                  className="dsh-key-btn h-9 px-3 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
                  title="恢复官方默认值（保留已填模型）"
                >
                  <span>恢复默认</span>
                </button>
              </>
            ) : (
              isRawDirty && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setRawJsoncDraft(config?.rawJsonc ?? '{}')}
                  className="dsh-key-btn h-9 px-3 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  <ArrowCounterClockwise size={13} />
                  <span>还原文件</span>
                </button>
              )
            )}
          </div>

          {tab === 'jsonc' ? (
            <button
              type="button"
              disabled={controlsDisabled || !rawValidation.ok}
              onClick={() => void handleSaveRawJsonc()}
              className="h-9 px-4 rounded-full dsh-accent-btn text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              {!saving && !isRawDirty && <Check size={13} weight="bold" />}
              <span>{saving ? '保存中…' : isRawDirty ? '保存 JSONC 源码' : '已同步源码'}</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => void handleSaveStructured()}
              className="h-9 px-4 rounded-full dsh-accent-btn text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              {!saving && !isDirty && <Check size={13} weight="bold" />}
              <span>{saving ? '保存中…' : isDirty ? '保存全部配置' : '再次保存配置'}</span>
            </button>
          )}
        </div>
        <div className="text-[11px] dsh-text-ter leading-relaxed flex items-center justify-between gap-2 flex-wrap">
          <span>
            写入宿主机 <span className="font-mono">magic-context.jsonc</span>（自动保留 OpenCode/OMP 与自定义高级字段）
          </span>
          {tab !== 'jsonc' && isDirty && (
            <span className="font-medium" style={{ color: 'var(--dsh-accent)' }}>
              有未保存更改
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
