import { useEffect, useMemo, useState } from 'react';
import { attachmentSummary } from '@pi-go/protocol';
import { CaretRight, Check, Copy, TerminalWindow, WarningCircle } from '@phosphor-icons/react';
import type { ChatItem } from '../../store/types';
import { Collapse } from '../ui/Collapse';
import { useCopyFeedback } from '../useCopyFeedback';

export function Trajectory({ chat }: { chat: ChatItem | null }) {
  const { copiedKey, copyText } = useCopyFeedback();
  const [openStepKey, setOpenStepKey] = useState<string | null>(null);
  const [turnOpenMap, setTurnOpenMap] = useState<Record<string, boolean>>({});
  const [trajectoryLimit, setTrajectoryLimit] = useState(30);
  const [turnStepLimits, setTurnStepLimits] = useState<Record<string, number>>({});

  const { trajectoryTurns, totalStepCount, runningStepCount } = useMemo(() => {
    const turns = chat?.turns ?? [];
    const list: Array<{
      turn: (typeof turns)[number];
      turnNumber: number;
      steps: Array<{ st: (typeof turns)[number]['steps'][number]; sIdx: number }>;
    }> = [];
    let totalSteps = 0;
    let runningSteps = 0;
    for (let tIdx = turns.length - 1; tIdx >= 0; tIdx--) {
      const turn = turns[tIdx]!;
      if (turn.steps.length === 0) continue;
      totalSteps += turn.steps.length;
      const steps = turn.steps.map((st, sIdx) => {
        if (st.running) runningSteps += 1;
        return { st, sIdx };
      });
      list.push({ turn, turnNumber: tIdx + 1, steps });
    }
    return { trajectoryTurns: list, totalStepCount: totalSteps, runningStepCount: runningSteps };
  }, [chat?.turns]);

  const latestTrajectoryTurnId = trajectoryTurns[0]?.turn.id ?? null;

  useEffect(() => {
    setTurnOpenMap({});
  }, [chat?.id, latestTrajectoryTurnId]);

  const visibleTrajectory =
    trajectoryTurns.length > trajectoryLimit ? trajectoryTurns.slice(0, trajectoryLimit) : trajectoryTurns;
  const remainingTrajectory = trajectoryTurns.length - visibleTrajectory.length;

  return (
    <div className="space-y-3">
      {/* Quiet header */}
      <div className="px-1.5 flex items-center justify-between text-[11.5px]">
        <span className="font-medium dsh-text-sec">工具执行轨迹</span>
        <span className="text-[11px] dsh-text-ter tabular flex items-center gap-1.5">
          {runningStepCount > 0 && <span className="quiet-arc" style={{ width: 11, height: 11 }} />}
          <span>{runningStepCount > 0 ? `${runningStepCount} 项运行中` : `共 ${totalStepCount} 步`}</span>
        </span>
      </div>

      {totalStepCount === 0 ? (
        <div className="dsh-glass-card rounded-[14px] px-4 py-5 text-center space-y-1">
          <div className="text-xs font-medium">暂无工具调用记录</div>
          <div className="text-[11.5px] dsh-text-ter leading-relaxed">
            当 Pi 调用工具时，每一步的参数与输出会实时记录在这里。
          </div>
        </div>
      ) : (
        <>
        {visibleTrajectory.map(({ turn, turnNumber, steps }) => {
          const isLatest = turn.id === latestTrajectoryTurnId;
          const isTurnOpen = turnOpenMap[turn.id] ?? isLatest;
          const hasRunning = steps.some(({ st }) => st.running);
          const hasError = steps.some(({ st }) => st.isError);
          const stepLimit = turnStepLimits[turn.id] ?? 30;
          const hiddenTurnSteps = Math.max(0, steps.length - stepLimit);
          const visibleTurnSteps = hiddenTurnSteps > 0 ? steps.slice(hiddenTurnSteps) : steps;
          return (
            <div key={turn.id} className="dsh-glass-card rounded-[14px] overflow-hidden">
              <button
                type="button"
                onClick={() => setTurnOpenMap((prev) => ({ ...prev, [turn.id]: !isTurnOpen }))}
                className={`w-full px-2.5 py-1.5 flex items-center justify-between gap-1.5 text-left text-[11.5px] hover:bg-[var(--dsh-pill-bg)] transition-colors ${
                  isTurnOpen ? 'dsh-hair-b' : ''
                }`}
              >
                <span className="font-medium truncate min-w-0 flex-1">
                  <span className="dsh-text-ter mr-1.5 tabular">#{turnNumber}</span>
                  {attachmentSummary(turn.userText) || '对话轮次'}
                </span>
                <span className="dsh-text-ter shrink-0 tabular inline-flex items-center gap-1.5">
                  {hasRunning && <span className="quiet-arc" style={{ width: 11, height: 11 }} />}
                  {!hasRunning && hasError && <WarningCircle size={12} style={{ color: 'var(--dsh-err)' }} />}
                  <span>{steps.length} 步</span>
                  <CaretRight size={13} className={`dsh-text-ter dsh-chevron ${isTurnOpen ? 'rotate-90' : ''}`} />
                </span>
              </button>
              <Collapse open={isTurnOpen}>
                {isTurnOpen && (
                  <div className="divide-y divide-[var(--dsh-hairline)]">
                    {hiddenTurnSteps > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setTurnStepLimits((prev) => ({ ...prev, [turn.id]: (prev[turn.id] ?? 30) + 30 }))
                        }
                        className="w-full px-2.5 py-1.5 text-center text-[11px] font-medium hover:bg-[var(--dsh-pill-bg)] transition-colors"
                        style={{ color: 'var(--dsh-accent)' }}
                      >
                        显示更早 {Math.min(30, hiddenTurnSteps)} 步（还有 {hiddenTurnSteps} 步）
                      </button>
                    )}
                    {visibleTurnSteps.map(({ st, sIdx }) => {
                      const key = `${turn.id}:${sIdx}`;
                      const open = openStepKey === key;
                      const hasMeta = Boolean(st.toolName || st.running || st.durationMs !== undefined || st.isError);
                      return (
                        <div key={key}>
                          <button
                            type="button"
                            onClick={() => setOpenStepKey(open ? null : key)}
                            className="w-full px-2.5 py-1.5 flex items-center justify-between gap-1.5 text-left hover:bg-[var(--dsh-pill-bg)] transition-colors"
                          >
                            <div className="flex items-center gap-1.5 min-w-0 flex-1">
                              <span
                                className="w-6 h-6 rounded-lg flex items-center justify-center shrink-0"
                                style={{
                                  background: st.isError
                                    ? 'color-mix(in srgb, var(--dsh-err) 14%, transparent)'
                                    : 'var(--dsh-pill-bg)',
                                  color: st.isError ? 'var(--dsh-err)' : 'var(--dsh-text-secondary)'
                                }}
                              >
                                {st.isError ? <WarningCircle size={13} /> : <TerminalWindow size={13} />}
                              </span>
                              <div className="min-w-0 flex-1">
                                <div className="text-xs font-mono truncate">{st.text}</div>
                                {hasMeta && (
                                  <div className="text-[10.5px] dsh-text-ter flex items-center gap-1.5">
                                    {st.toolName && <span className="font-mono">{st.toolName}</span>}
                                    {st.running && <span>{st.toolName ? '· 运行中' : '运行中'}</span>}
                                    {!st.running && st.durationMs !== undefined && (
                                      <span className="tabular">{st.toolName ? `· ${st.durationMs}ms` : `${st.durationMs}ms`}</span>
                                    )}
                                    {st.isError && (
                                      <span style={{ color: 'var(--dsh-err)' }}>
                                        {st.toolName || st.running || st.durationMs !== undefined ? '· 失败' : '失败'}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </div>
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              {st.running ? (
                                <span className="quiet-arc" style={{ width: 12, height: 12 }} />
                              ) : st.detail ? (
                                <CaretRight size={13} className={`dsh-text-ter dsh-chevron ${open ? 'rotate-90' : ''}`} />
                              ) : null}
                            </div>
                          </button>
                          {st.detail && open && (
                            <div className="px-2.5 pb-2 pt-1 space-y-1.5 dsh-tab-enter">
                              <div className="flex items-center justify-between text-[10.5px] dsh-text-ter">
                                <span>参数与输出</span>
                                <button
                                  type="button"
                                  onClick={() => copyText(key, st.detail!)}
                                  className="inline-flex items-center gap-1 hover:text-[var(--dsh-text)]"
                                >
                                  {copiedKey === key ? <Check size={11} /> : <Copy size={11} />}
                                  <span>{copiedKey === key ? '已复制' : '复制'}</span>
                                </button>
                              </div>
                              <pre
                                className="text-[11px] font-mono dsh-text-sec whitespace-pre-wrap break-all rounded-xl p-2.5 max-h-56 overflow-y-auto quiet-scroll select-text"
                                style={{ background: 'var(--dsh-code-bg)', border: '1px solid var(--dsh-hairline)' }}
                              >
                                {st.detail}
                              </pre>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </Collapse>
            </div>
          );
        })}
        {remainingTrajectory > 0 && (
          <button
            type="button"
            onClick={() => setTrajectoryLimit((n) => n + 30)}
            className="w-full py-2 rounded-full dsh-glass-pill text-[11.5px] font-medium dsh-text-sec pressable"
          >
            显示更早 {Math.min(30, remainingTrajectory)} 轮（剩余 {remainingTrajectory} 轮）
          </button>
        )}
        </>
      )}
    </div>
  );
}
