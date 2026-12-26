import { ToggleSwitch } from '../ui/ToggleSwitch';
import { useCallback, useState } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { useSettingsSave, type SettingsSaveListener } from '../settingsSave';
import { usePinnedModels } from './selectors';

export function TitleSummaryPage({ onSaveState }: { onSaveState: SettingsSaveListener }) {
  const titleSummaryModel = useAppStore(s => s.titleSummaryModel);
  const setTitleSummaryModel = useAppStore(s => s.setTitleSummaryModel);
  const showToast = useAppStore(s => s.showToast);
  const pinnedModels = usePinnedModels();
  const [titleSummaryEnabled, setTitleSummaryEnabled] = useState(Boolean(titleSummaryModel));
  const [titleSummaryDraft, setTitleSummaryDraft] = useState(titleSummaryModel || '');
  const [titleSummarySaving, setTitleSummarySaving] = useState(false);
  const savedTitleEnabled = Boolean(titleSummaryModel);
  const titleSummaryDirty =
    (titleSummaryEnabled !== savedTitleEnabled ||
      (titleSummaryEnabled && titleSummaryDraft.trim() !== (titleSummaryModel || '')));

  const handleSaveTitleSummary = useCallback(async (): Promise<boolean> => {
    if (titleSummaryEnabled && !titleSummaryDraft.trim().includes('/')) {
      showToast('请选择模型或填写 provider/model-id 格式');
      return false;
    }
    setTitleSummarySaving(true);
    try {
      return await setTitleSummaryModel(titleSummaryEnabled ? titleSummaryDraft.trim() : '');
    } finally {
      setTitleSummarySaving(false);
    }
  }, [titleSummaryEnabled, titleSummaryDraft, showToast, setTitleSummaryModel]);

  const handleRevertTitleSummary = useCallback(() => {
    setTitleSummaryEnabled(Boolean(titleSummaryModel));
    setTitleSummaryDraft(titleSummaryModel || '');
  }, [titleSummaryModel]);

  useSettingsSave(onSaveState, {
    visible: true, dirty: titleSummaryDirty, saving: titleSummarySaving,
    onSave: handleSaveTitleSummary, onRevert: handleRevertTitleSummary
  });

  return (
    <>
      <div className="dsh-glass-card rounded-[14px] overflow-hidden">
        <button
          aria-pressed={titleSummaryEnabled}
          type="button"
          onClick={() => {
            const next = !titleSummaryEnabled;
            setTitleSummaryEnabled(next);
            if (next && !titleSummaryDraft.trim()) {
              const fallback = pinnedModels[0]?.key || '';
              if (fallback) setTitleSummaryDraft(fallback);
            }
          }}
          className="w-full px-3 py-2.5 flex items-center justify-between gap-2 text-left pressable dsh-row"
        >
          <div className="min-w-0">
            <div className="text-[14px] font-semibold">自动总结新会话标题</div>
            <div className="text-[11.5px] dsh-text-ter mt-0.5">
              新会话发送首句提示词时在后台自动提炼简短标题
            </div>
          </div>
          <ToggleSwitch on={titleSummaryEnabled} />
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
              disabled={!titleSummaryEnabled}
              value={pinnedModels.some((m) => m.key === titleSummaryDraft) ? titleSummaryDraft : ''}
              onChange={(e) => {
                if (e.target.value) setTitleSummaryDraft(e.target.value);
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
            disabled={!titleSummaryEnabled}
            value={titleSummaryDraft}
            onChange={(e) => setTitleSummaryDraft(e.target.value)}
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
