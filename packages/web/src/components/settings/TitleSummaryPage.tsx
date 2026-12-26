import { ToggleSwitch } from '../ui/ToggleSwitch';
import { useMemo, useState } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { useSettingsSave, type SettingsSaveListener } from '../settingsSave';
import { useSettingsDraft } from './useSettingsDraft';
import { usePinnedModels } from './selectors';

type SummaryDraft = { enabled: boolean; model: string };

function sameSummary(a: SummaryDraft, b: SummaryDraft): boolean {
  return a.enabled === b.enabled && (!a.enabled || a.model.trim() === b.model.trim());
}

export function TitleSummaryPage({ onSaveState }: { onSaveState: SettingsSaveListener }) {
  const titleSummaryModel = useAppStore(s => s.titleSummaryModel);
  const setTitleSummaryModel = useAppStore(s => s.setTitleSummaryModel);
  const showToast = useAppStore(s => s.showToast);
  const pinnedModels = usePinnedModels();
  const baseline = useMemo(() => ({ enabled: Boolean(titleSummaryModel), model: titleSummaryModel }), [titleSummaryModel]);
  const form = useSettingsDraft(baseline, sameSummary);
  const { enabled, model } = form.draft;
  const [saving, setSaving] = useState(false);
  const offline = useAppStore(s => Boolean(s.activeHostId) && s.connectedHostId !== s.activeHostId);

  function setModel(value: string) {
    form.update(prev => ({ ...prev, model: value }));
  }

  async function save(): Promise<boolean> {
    if (enabled && !/^[^/\s]+\/[^\s]+$/.test(model.trim())) {
      showToast('请选择模型或填写 provider/model-id 格式');
      return false;
    }
    setSaving(true);
    try {
      const saved = await setTitleSummaryModel(enabled ? model.trim() : '');
      if (saved) form.reset();
      return saved;
    } finally {
      setSaving(false);
    }
  }

  useSettingsSave(onSaveState, {
    visible: true, dirty: form.dirty, conflict: form.conflict, saving, disabled: offline,
    onSave: save, onRevert: form.reset
  });

  return (
    <>
      <div className="dsh-glass-card rounded-[14px] overflow-hidden">
        <button
          aria-pressed={enabled}
          type="button"
          disabled={saving}
          onClick={() => form.update(prev => ({
            enabled: !prev.enabled,
            model: prev.enabled || prev.model.trim() ? prev.model : pinnedModels[0]?.key || ''
          }))}
          className="w-full px-3 py-2.5 flex items-center justify-between gap-2 text-left pressable dsh-row"
        >
          <div className="min-w-0">
            <div className="text-[14px] font-semibold">自动总结新会话标题</div>
            <div className="text-[11.5px] dsh-text-ter mt-0.5">
              新会话发送首句提示词时在后台自动提炼简短标题
            </div>
          </div>
          <ToggleSwitch on={enabled} />
        </button>
      </div>

      <div className="space-y-1.5">
        <div className="px-3 text-[13px] font-medium dsh-text-sec">选择总结模型</div>
        <div className="dsh-glass-card rounded-[14px] p-3 space-y-2.5">
          <div className="text-[11.5px] dsh-text-ter leading-relaxed">
            推荐使用响应快的轻量或免费模型（如 <span className="font-mono">opencode-go/iceman-contributor-free</span>）。标题生成异步在宿主机执行，不会阻塞首轮对话流式输出。
          </div>

          {pinnedModels.length > 0 && (
            <select
              disabled={saving || !enabled}
              value={pinnedModels.some((m) => m.key === model) ? model : ''}
              onChange={(e) => {
                if (e.target.value) setModel(e.target.value);
              }}
              className="w-full h-9 rounded-xl px-2.5 text-xs focus:outline-none disabled:opacity-50"
              style={{ background: 'var(--dsh-pill-bg)' }}
            >
              <option value="">从已选模型中选择…</option>
              {pinnedModels.map((m) => (
                <option key={m.key} value={m.key}>
                  {m.label}
                </option>
              ))}
            </select>
          )}

          <input
            type="text"
            disabled={saving || !enabled}
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder="provider/model-id（如 opencode-go/iceman-contributor-free）"
            className="w-full h-9 rounded-xl px-2.5 text-xs font-mono focus:outline-none disabled:opacity-50"
            style={{ background: 'var(--dsh-pill-bg)' }}
          />

          <div className="flex items-center justify-between gap-2 pt-2 dsh-hair-t text-[11px] dsh-text-ter">
            <span className="truncate">
              当前生效：{titleSummaryModel ? <span className="font-mono">{titleSummaryModel}</span> : '未启用'}
            </span>
            <span className="shrink-0 opacity-80">修改后点击右上角保存</span>
          </div>
        </div>
      </div>
    </>
  );
}
