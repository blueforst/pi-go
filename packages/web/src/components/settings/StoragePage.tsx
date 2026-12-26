import { useAppFields, useHostInfo } from '../../store/useAppFields';
import { selectActiveHost } from '../../store/sessionSelectors';
import React, { useEffect, useState } from 'react';
import { Archive, ArrowClockwise, ArrowCounterClockwise, HardDrives, Trash } from '@phosphor-icons/react';
import { useAppStore } from '../../store/useAppStore';
import { formatBytes } from '../../lib/format';
import { useShallow } from 'zustand/react/shallow';

export function StoragePage() {
  const {
    diskUsage, diskUsageLoading, fetchDiskUsage, setArchiveChat, deleteChat,
    restoreAllArchivedChats, deleteAllArchivedChats, connectedHostId, setActiveSheet
  } = useAppFields(
    'diskUsage', 'diskUsageLoading', 'fetchDiskUsage', 'setArchiveChat', 'deleteChat',
    'restoreAllArchivedChats', 'deleteAllArchivedChats', 'connectedHostId', 'setActiveSheet'
  );
  const host = useHostInfo();
  const [confirmArchiveDeleteId, setConfirmArchiveDeleteId] = useState<string | null>(null);
  const [confirmClearArchived, setConfirmClearArchived] = useState(false);

  const archivedChats = useAppStore(useShallow(s => selectActiveHost(s)?.chats.filter(c => c.archived) ?? []));
  useEffect(() => {
    if (connectedHostId) void fetchDiskUsage();
  }, [connectedHostId, fetchDiskUsage]);

  const catColors: Record<string, string> = {
    sessions: 'var(--dsh-accent)',
    'pi-agent': 'var(--dsh-ok)',
    'magic-context': '#9B7BD8',
    'pigo-config': 'var(--dsh-warn)',
    'desktop-runtime': '#349ba8'
  };
  const totalBytes = diskUsage?.totalBytes ?? 0;

  return (
    <>
      {/* 1. Pi Disk Usage Breakdown */}
      <div className="space-y-1.5">
        <div className="px-3 flex items-center justify-between text-[13px]">
          <span className="font-medium dsh-text-sec inline-flex items-center gap-1.5">
            <HardDrives size={14} className="opacity-75" />
            <span>Pi 磁盘占用</span>
          </span>
          {connectedHostId && (
            <button
              type="button"
              disabled={diskUsageLoading}
              onClick={() => void fetchDiskUsage()}
              className="dsh-key-btn px-2 h-7 text-[11.5px] inline-flex items-center gap-1 disabled:opacity-50"
              title="重新统计宿主机 Pi 磁盘占用"
            >
              <ArrowClockwise size={12} className={diskUsageLoading ? 'animate-spin' : ''} />
              <span>刷新</span>
            </button>
          )}
        </div>

        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          {!connectedHostId ? (
            <div className="px-4 py-6 text-center space-y-2">
              <div className="text-xs dsh-text-ter">连接宿主机后可查看 Pi 会话、配置与扩展的实时磁盘占用</div>
              <button
                type="button"
                onClick={() => setActiveSheet('pair')}
                className="h-8 px-3.5 rounded-full text-xs font-medium pressable"
                style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
              >
                连接宿主机
              </button>
            </div>
          ) : diskUsageLoading && !diskUsage ? (
            <div className="px-4 py-6 flex items-center justify-center gap-2 text-xs dsh-text-ter">
              <span className="quiet-arc" />
              <span>正在统计宿主机 Pi 磁盘占用…</span>
            </div>
          ) : diskUsage ? (
            <>
              <div className="px-4 pt-3.5 pb-3 space-y-2.5">
                {diskUsage.categories.some(category => category.incomplete) && (
                  <p role="status" className="text-xs dsh-text-sec">部分文件无法读取，仅统计可访问的文件。</p>
                )}
                <div className="flex items-baseline justify-between gap-2">
                  <div>
                    <div className="text-[22px] font-semibold tabular tracking-tight leading-none">
                      {formatBytes(totalBytes)}
                    </div>
                    <div className="text-[11px] dsh-text-ter mt-1 tabular">
                      {diskUsage.sessionCount} 个会话 · {archivedChats.length} 个已归档
                    </div>
                  </div>
                  <span className="text-[11px] dsh-text-ter tabular">
                    {host?.name || '宿主机'}
                  </span>
                </div>

                {/* Proportional multi-segment storage bar */}
                <div
                  className="h-[6px] rounded-full overflow-hidden flex gap-[2px]"
                  style={{ background: 'var(--dsh-pill-bg)' }}
                >
                  {totalBytes > 0 &&
                    diskUsage.categories
                      .filter((c) => c.bytes > 0)
                      .map((c) => {
                        const pct = Math.max(2, (c.bytes / totalBytes) * 100);
                        return (
                          <div
                            key={c.key}
                            title={`${c.label}：${formatBytes(c.bytes)}`}
                            className="h-full first:rounded-l-full last:rounded-r-full dsh-bar-fill"
                            style={{
                              width: `${pct}%`,
                              background: catColors[c.key] || 'var(--dsh-accent)'
                            }}
                          />
                        );
                      })}
                </div>
              </div>

              <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />

              <div>
                {diskUsage.categories.map((cat, idx) => (
                  <React.Fragment key={cat.key}>
                    {idx > 0 && (
                      <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                    )}
                    <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ background: catColors[cat.key] || 'var(--dsh-accent)' }}
                        />
                        <div className="min-w-0">
                          <div className="text-[13px] font-medium truncate">{cat.label}</div>
                          <div className="text-[10.5px] font-mono dsh-text-ter truncate mt-0.5" title={cat.path}>
                            {cat.path}
                          </div>
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="text-[13px] font-medium tabular">{formatBytes(cat.bytes)}</div>
                          <div className="text-[10.5px] dsh-text-ter tabular">
                            {cat.incomplete && '部分可读 · '}{cat.fileCount.toLocaleString('zh-CN')} 个文件
                          </div>
                      </div>
                    </div>
                  </React.Fragment>
                ))}
              </div>
            </>
          ) : (
            <div className="px-4 py-5 text-center text-xs dsh-text-ter">
              暂未获取到宿主机磁盘信息，点击右上角刷新重试
            </div>
          )}
        </div>
      </div>

      {/* 2. Archived Sessions Management */}
      <div className="space-y-1.5">
        <div className="px-3 flex items-center justify-between gap-2 text-[13px]">
          <span className="font-medium dsh-text-sec inline-flex items-center gap-1.5">
            <Archive size={14} className="opacity-75" />
            <span>已归档会话 · {archivedChats.length}</span>
          </span>
          {archivedChats.length > 0 && (
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setConfirmClearArchived(false);
                  restoreAllArchivedChats();
                }}
                className="dsh-key-btn px-2 h-7 text-[11.5px] font-medium"
              >
                全部复原
              </button>
              <button
                type="button"
                onClick={() => {
                  if (confirmClearArchived) {
                    deleteAllArchivedChats();
                    setConfirmClearArchived(false);
                  } else {
                    setConfirmClearArchived(true);
                  }
                }}
                className="dsh-key-btn px-2 h-7 text-[11.5px] font-medium"
                style={{
                  color: 'var(--dsh-err)',
                  background: confirmClearArchived
                    ? 'color-mix(in srgb, var(--dsh-err) 12%, transparent)'
                    : undefined
                }}
              >
                {confirmClearArchived ? '确认清空' : '清空'}
              </button>
            </div>
          )}
        </div>

        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          {archivedChats.length === 0 ? (
            <div className="px-5 py-7 text-center space-y-2">
              <div
                className="w-10 h-10 mx-auto rounded-xl flex items-center justify-center"
                style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-tertiary)' }}
              >
                <Archive size={18} />
              </div>
              <div className="text-[13px] font-medium">暂无已归档会话</div>
              <div className="text-xs dsh-text-ter leading-relaxed [text-wrap:balance]">
                在左侧边栏点击会话右侧的归档图标可将对话移至此页，随时复原或永久删除以释放磁盘空间。
              </div>
            </div>
          ) : (
            <div>
              {archivedChats.map((c, idx) => {
                const ws = host?.workspaces.find((w) => w.id === c.wsId);
                const confirming = confirmArchiveDeleteId === c.id;
                return (
                  <React.Fragment key={c.id}>
                    {idx > 0 && (
                      <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                    )}
                    <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-medium truncate">{c.title}</div>
                        <div className="text-[11px] dsh-text-ter truncate mt-0.5 tabular">
                          {ws ? ws.name : '未分组'}
                          {c.sizeBytes ? ` · ${formatBytes(c.sizeBytes)}` : ''}
                          {c.group ? ` · ${c.group}` : ''}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            setConfirmArchiveDeleteId(null);
                            setArchiveChat(c.id, false);
                          }}
                          className="dsh-key-btn h-7 px-2.5 text-[11.5px] font-medium inline-flex items-center gap-1"
                          style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                          title="复原到左侧边栏"
                        >
                          <ArrowCounterClockwise size={12} />
                          <span>复原</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (confirming) {
                              deleteChat(c.id);
                              setConfirmArchiveDeleteId(null);
                            } else {
                              setConfirmArchiveDeleteId(c.id);
                            }
                          }}
                          className="dsh-key-btn h-7 px-2 text-[11.5px] font-medium inline-flex items-center gap-1"
                          style={{
                            color: 'var(--dsh-err)',
                            background: confirming
                              ? 'color-mix(in srgb, var(--dsh-err) 12%, transparent)'
                              : undefined
                          }}
                          title="永久删除会话文件"
                        >
                          <Trash size={12} />
                          <span>{confirming ? '确认删除' : '删除'}</span>
                        </button>
                      </div>
                    </div>
                  </React.Fragment>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
