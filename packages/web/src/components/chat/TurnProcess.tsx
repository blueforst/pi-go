import { memo, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { ArrowUp, CaretRight, CheckCircle, FileText, Lightbulb, PencilSimple, TerminalWindow, WarningCircle } from '@phosphor-icons/react';
import type { ChatStep, ChatTurn } from '../../store/types';
import { Collapse } from '../ui/Collapse';
import { ToolStepDetail } from '../ToolStepDetail';

const STEP_LABELS: Record<ChatStep['kind'], string> = {
  read: '读取',
  edit: '编辑',
  run: '运行',
  think: '思考'
};

const INITIAL_STEP_WINDOW = 24;
const STEP_WINDOW_STEP = 30;

function renderStepIcon(kind: ChatStep['kind']) {
  if (kind === 'read') return <FileText size={15} style={{ color: 'var(--dsh-accent)' }} />;
  if (kind === 'edit') return <PencilSimple size={15} style={{ color: 'var(--dsh-warn)' }} />;
  if (kind === 'run') return <TerminalWindow size={15} className="dsh-text-sec" />;
  return <Lightbulb size={15} style={{ color: 'var(--dsh-brand-blue)' }} />;
}

// Keep expansion choices in the parent row when off-screen content is
// temporarily replaced by a measured placeholder. Undefined means unopened.
export interface ProcessState {
  thinkingOpen?: boolean;
  traceOpen?: boolean;
  stepWindow?: number;
  steps?: Record<number, boolean>;
}

type ProcessProps = Pick<ChatTurn, 'thinking' | 'thinkingDuration' | 'steps'> & {
  keyPrefix: string;
  hasReply: boolean;
  turnRunning: boolean;
  foldCompletedSteps: boolean;
  state: ProcessState;
  update: Dispatch<SetStateAction<ProcessState>>;
};

export const TurnProcess = memo(function TurnProcess({
  thinking, thinkingDuration, steps, keyPrefix, hasReply, turnRunning, foldCompletedSteps, state, update
}: ProcessProps) {
  const { thinkingOpen, stepWindow = INITIAL_STEP_WINDOW } = state;
  const traceOpen = state.traceOpen ?? !foldCompletedSteps;
  const shouldShowTrace = turnRunning || traceOpen;
  const [wasVisible, setWasVisible] = useState(shouldShowTrace);
  useEffect(() => {
    if (shouldShowTrace) setWasVisible(true);
  }, [shouldShowTrace]);
  const hiddenStepCount = Math.max(0, steps.length - stepWindow);
  const visibleSteps = hiddenStepCount > 0 ? steps.slice(hiddenStepCount) : steps;

  return (
    <div className="space-y-0.5 min-w-0">
      {thinking && (
        <div>
          <button
            type="button"
            aria-expanded={!!thinkingOpen}
            onClick={() => update(s => ({ ...s, thinkingOpen: !s.thinkingOpen }))}
            className="dsh-stream-row inline-flex items-center gap-1.5 text-left"
          >
            <span className="w-5 h-5 flex items-center justify-center shrink-0">
              <Lightbulb
                size={14}
                style={{ color: turnRunning ? 'var(--dsh-brand-blue)' : 'var(--dsh-text-tertiary)' }}
              />
            </span>
            <span className={`text-[12.5px] font-medium ${turnRunning && !hasReply ? 'dsh-shimmer-text' : 'dsh-text-sec'}`}>
              {turnRunning && !hasReply ? '思考中…' : `已思考${thinkingDuration ? ` · ${thinkingDuration}` : ''}`}
            </span>
            <CaretRight size={13} className={`dsh-text-ter dsh-chevron shrink-0 ${thinkingOpen ? 'rotate-90' : ''}`} />
          </button>
          {thinkingOpen !== undefined && (
            <Collapse open={!!thinkingOpen}>
              <div className="dsh-stream-guide pt-0.5 pb-1.5">
                <div className="text-[12.5px] dsh-text-sec leading-relaxed select-text whitespace-pre-wrap break-words">
                  {thinking}
                </div>
              </div>
            </Collapse>
          )}
        </div>
      )}

      {!turnRunning && steps.length > 0 && (
        <div>
          <button
            type="button"
            aria-expanded={traceOpen}
            onClick={() => update(s => ({ ...s, traceOpen: !(s.traceOpen ?? !foldCompletedSteps) }))}
            className="dsh-stream-row inline-flex items-center gap-1.5 text-left"
          >
            <span className="w-5 h-5 flex items-center justify-center shrink-0">
              <CheckCircle size={14} style={{ color: 'var(--dsh-ok)' }} />
            </span>
            <span className="text-[12.5px] dsh-text-sec">已完成 · {steps.length} 步</span>
            <CaretRight size={13} className={`dsh-text-ter dsh-chevron shrink-0 ${traceOpen ? 'rotate-90' : ''}`} />
          </button>
        </div>
      )}

      {steps.length > 0 && (shouldShowTrace || wasVisible) && (
        <Collapse open={shouldShowTrace} contentClassName="space-y-0.5">
          {hiddenStepCount > 0 && (
            <button
              type="button"
              onClick={() => update(s => ({ ...s, stepWindow: (s.stepWindow ?? INITIAL_STEP_WINDOW) + STEP_WINDOW_STEP }))}
              className="dsh-stream-row inline-flex items-center gap-1.5 text-left text-[11.5px] font-medium"
              style={{ color: 'var(--dsh-accent)' }}
            >
              <span className="w-5 h-5 flex items-center justify-center shrink-0">
                <ArrowUp size={12} />
              </span>
              <span>
                展开更早 {Math.min(STEP_WINDOW_STEP, hiddenStepCount)} 步（上方还有 {hiddenStepCount} 步）
              </span>
            </button>
          )}
          <div className="dsh-step-list space-y-0.5">
            {visibleSteps.map((st, offset) => {
              const idx = hiddenStepCount + offset;
              const key = `${keyPrefix}:${idx}`;
              const open = Boolean(state.steps?.[idx]);
              const detailMounted = state.steps?.[idx] !== undefined;
              const [addPart, delPart] = (st.diff ?? '').split(' ');
              return (
                <div key={key} className="dsh-step-item min-w-0">
                  <button
                    type="button"
                    disabled={!st.detail}
                    onClick={() => update(s => ({ ...s, steps: { ...s.steps, [idx]: !s.steps?.[idx] } }))}
                    aria-expanded={st.detail ? open : undefined}
                    className="dsh-stream-row w-full flex items-center justify-between gap-2 text-left"
                  >
                    <div className="flex items-center gap-1.5 min-w-0 flex-1">
                      <span className="w-5 h-5 flex items-center justify-center shrink-0">
                        {st.isError ? <WarningCircle size={15} style={{ color: 'var(--dsh-err)' }} /> : renderStepIcon(st.kind)}
                      </span>
                      <span className="text-[12.5px] dsh-text-sec shrink-0">{STEP_LABELS[st.kind]}</span>
                      <span className="text-[11.5px] dsh-text-ter font-mono truncate">{st.text}</span>
                    </div>
                    <span className="flex items-center gap-1.5 shrink-0">
                      {st.running ? (
                        <span className="quiet-arc shrink-0" />
                      ) : st.diff ? (
                        <span className="text-[11.5px] font-mono tabular">
                          <span style={{ color: 'var(--dsh-ok)' }}>{addPart}</span>
                          {delPart && delPart !== '-0' && (
                            <span style={{ color: 'var(--dsh-err)' }} className="ml-1">{delPart.replace('-', '−')}</span>
                          )}
                        </span>
                      ) : !st.running && typeof st.durationMs === 'number' && st.durationMs >= 1000 ? (
                        <span className="text-[10.5px] tabular dsh-text-ter">{(st.durationMs / 1000).toFixed(1)}s</span>
                      ) : null}
                      {st.detail && (
                        <CaretRight size={11} className={`dsh-text-ter dsh-chevron opacity-60 ${open ? 'rotate-90' : ''}`} />
                      )}
                    </span>
                  </button>
                  {st.detail && detailMounted && (
                    <Collapse open={open}>
                      <ToolStepDetail step={st} />
                    </Collapse>
                  )}
                </div>
              );
            })}
          </div>
        </Collapse>
      )}
    </div>
  );
});
