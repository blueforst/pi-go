import { isImeKey } from '../../lib/keyboard';
import { useAppFields, useSessionListHosts } from '../../store/useAppFields';
import { selectActiveHost } from '../../store/sessionSelectors';
import React, { useEffect, useState } from 'react';
import { FolderSimple, MagnifyingGlass, NotePencil, PencilSimple, Trash } from '@phosphor-icons/react';
import { useAppStore } from '../../store/useAppStore';
import { useSettingsColors } from './selectors';

export function WorkspacesPage() {
  const {
    blankWsId, setBlankWsId, startNewChatInWorkspace, renameWorkspace, removeWorkspace,
    setActiveSheet, showToast
  } = useAppFields(
    'blankWsId', 'setBlankWsId', 'startNewChatInWorkspace', 'renameWorkspace', 'removeWorkspace',
    'setActiveSheet', 'showToast'
  );

  const activeHostId = useAppStore(s => s.activeHostId);
  const host = selectActiveHost({ activeHostId, hosts: useSessionListHosts() });
  const HUE = useSettingsColors();
  const [wsQuery, setWsQuery] = useState('');
  const [renamingWsId, setRenamingWsId] = useState<string | null>(null);
  const [renameWsDraft, setRenameWsDraft] = useState('');
  const [confirmRemoveWsId, setConfirmRemoveWsId] = useState<string | null>(null);

  useEffect(() => {
    if (!renamingWsId) return;
    const cancel = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || isImeKey(e) || e.defaultPrevented || useAppStore.getState().activeSheet) return;
      e.preventDefault();
      setRenamingWsId(null);
    };
    window.addEventListener('keydown', cancel, true);
    return () => window.removeEventListener('keydown', cancel, true);
  }, [renamingWsId]);

  const wsList = host?.workspaces ?? [];
  const q = wsQuery.trim().toLowerCase();
  const filtered = wsList.filter(
    (w) => !q || `${w.name} ${w.path}`.toLowerCase().includes(q)
  );
  const activeByWs = new Map<string, number>();
  const archivedByWs = new Map<string, number>();
  for (const c of host?.chats ?? []) {
    if (!c.wsId) continue;
    if (c.archived) {
      archivedByWs.set(c.wsId, (archivedByWs.get(c.wsId) ?? 0) + 1);
    } else {
      activeByWs.set(c.wsId, (activeByWs.get(c.wsId) ?? 0) + 1);
    }
  }

  return (
    <>
      <div className="dsh-glass-card rounded-[16px] p-3.5 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[14px] font-semibold truncate">
            {host ? `${host.name} · 工作区目录` : '工作区目录'}
          </div>
          <div className="text-xs dsh-text-sec mt-0.5">
            已注册 {wsList.length} 个去重目录 · 按宿主机独立管理
          </div>
        </div>
        <button
          type="button"
          onClick={() => setActiveSheet(host ? 'picker' : 'pair')}
          className="px-3.5 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold shrink-0"
        >
          ＋ 添加主机目录
        </button>
      </div>

      {wsList.length >= 4 && (
        <div className="flex items-center gap-1.5 px-3 h-9 rounded-full dsh-glass-card">
          <MagnifyingGlass size={15} className="dsh-text-ter shrink-0" />
          <input
            type="text"
            value={wsQuery}
            onChange={(e) => setWsQuery(e.target.value)}
            placeholder="搜索工作区名称或路径…"
            className="w-full bg-transparent text-[13.5px] focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
          />
          {wsQuery && (
            <button type="button" onClick={() => setWsQuery('')} className="dsh-text-ter text-xs">
              ✕
            </button>
          )}
        </div>
      )}

      <div className="dsh-glass-card rounded-[14px] overflow-hidden">
        {filtered.length === 0 ? (
          <div className="px-4 py-8 text-center space-y-2">
            <div className="text-xs dsh-text-ter">
              {q
                ? `未找到匹配「${wsQuery.trim()}」的工作区`
                : '当前宿主机还没有注册工作区目录'}
            </div>
            {!q && host && (
              <button
                type="button"
                onClick={() => setActiveSheet('picker')}
                className="px-3.5 py-1.5 rounded-full text-xs font-medium pressable"
                style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
              >
                浏览宿主机添加目录
              </button>
            )}
          </div>
        ) : (
          filtered.map((w, idx) => {
            const isDefault = w.id === blankWsId || (!blankWsId && idx === 0);
            const activeCnt = activeByWs.get(w.id) ?? 0;
            const archivedCnt = archivedByWs.get(w.id) ?? 0;
            const isRenaming = renamingWsId === w.id;
            const isConfirmRemove = confirmRemoveWsId === w.id;

            const commitWsRename = async () => {
              const trimmed = renameWsDraft.trim();
              setRenamingWsId(null);
              if (trimmed && trimmed !== w.name) {
                await renameWorkspace(w.id, trimmed);
              }
            };

            return (
              <React.Fragment key={w.id}>
                {idx > 0 && <div className="dsh-settings-divider" />}
                <div className="px-3.5 py-3 space-y-2">
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                      <div
                        className="w-8 h-8 rounded-[10px] flex items-center justify-center shrink-0 mt-0.5"
                        style={{ background: HUE.ai.bg, color: HUE.ai.fg }}
                      >
                        <FolderSimple size={17} />
                      </div>
                      <div className="min-w-0 flex-1">
                        {isRenaming ? (
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              value={renameWsDraft}
                              autoFocus
                              onChange={(e) => setRenameWsDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (isImeKey(e.nativeEvent)) return;
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void commitWsRename();
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setRenamingWsId(null);
                                }
                              }}
                              className="flex-1 min-w-0 h-7 px-2 rounded-lg text-xs focus:outline-none"
                              style={{
                                background: 'var(--dsh-pill-bg)',
                                boxShadow:
                                  'inset 0 0 0 1px color-mix(in srgb, var(--dsh-accent) 45%, transparent)'
                              }}
                            />
                            <button
                              type="button"
                              onClick={() => void commitWsRename()}
                              className="px-2.5 h-7 rounded-full dsh-accent-btn text-[11px] font-medium shrink-0"
                            >
                              保存
                            </button>
                            <button
                              type="button"
                              onClick={() => setRenamingWsId(null)}
                              className="px-2 h-7 rounded-full text-[11px] dsh-text-sec shrink-0"
                              style={{ background: 'var(--dsh-pill-bg)' }}
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-[13.5px] font-semibold truncate">{w.name}</span>
                            {isDefault && (
                              <span
                                className="px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0"
                                style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                              >
                                新对话默认
                              </span>
                            )}
                            <span className="text-[11px] dsh-text-ter shrink-0">
                              {activeCnt} 个对话
                              {archivedCnt > 0 ? ` · ${archivedCnt} 已归档` : ''}
                            </span>
                          </div>
                        )}
                        <div
                          className="text-[11px] font-mono dsh-text-ter truncate mt-0.5"
                          title={w.path}
                        >
                          {w.path}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Action row */}
                  <div className="flex flex-wrap items-center justify-end gap-1.5 pl-10">
                    {!isDefault && (
                      <button
                        type="button"
                        onClick={() => {
                          setBlankWsId(w.id);
                          showToast(`已将「${w.name}」设为新对话默认工作区`);
                        }}
                        className="h-7 px-2.5 rounded-full text-[11px] font-medium dsh-text-sec pressable hover:bg-[var(--dsh-pill-bg)]"
                        style={{ background: 'var(--dsh-pill-bg)' }}
                      >
                        设为默认
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => startNewChatInWorkspace(w.id)}
                      className="h-7 px-2.5 rounded-full text-[11px] font-medium pressable inline-flex items-center gap-1"
                      style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                    >
                      <NotePencil size={12} />
                      <span>在此新建对话</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmRemoveWsId(null);
                        setRenamingWsId(w.id);
                        setRenameWsDraft(w.name);
                      }}
                      className="h-7 px-2.5 rounded-full text-[11px] font-medium dsh-text-sec pressable inline-flex items-center gap-1"
                      style={{ background: 'var(--dsh-pill-bg)' }}
                    >
                      <PencilSimple size={12} />
                      <span>重命名</span>
                    </button>
                    {isConfirmRemove ? (
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={async () => {
                            setConfirmRemoveWsId(null);
                            await removeWorkspace(w.id);
                          }}
                          className="h-7 px-2.5 rounded-full text-[11px] font-semibold pressable"
                          style={{
                            background: 'color-mix(in srgb, var(--dsh-err) 14%, transparent)',
                            color: 'var(--dsh-err)'
                          }}
                        >
                          确认移除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRemoveWsId(null)}
                          className="h-7 px-2 rounded-full text-[11px] dsh-text-sec pressable"
                          style={{ background: 'var(--dsh-pill-bg)' }}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setRenamingWsId(null);
                          setConfirmRemoveWsId(w.id);
                        }}
                        className="h-7 px-2.5 rounded-full text-[11px] font-medium pressable inline-flex items-center gap-1"
                        style={{
                          background: 'var(--dsh-pill-bg)',
                          color: 'var(--dsh-err)'
                        }}
                      >
                        <Trash size={12} />
                        <span>移除</span>
                      </button>
                    )}
                  </div>
                </div>
              </React.Fragment>
            );
          })
        )}
      </div>

      <div className="px-2 text-[11.5px] dsh-text-ter leading-relaxed">
        每个会话独立绑定创建时选择的工作区目录，同一目录可并行多个会话；重命名或移除工作区仅修改列表记录，不会改动磁盘文件夹或历史对话。
      </div>
    </>
  );
}
