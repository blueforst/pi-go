import { useMemo, useState } from 'react';
import { attachmentSummary } from '@pi-go/protocol';
import { CaretRight, Check, Copy, Path, TerminalWindow, WarningCircle } from '@phosphor-icons/react';
import { turnLabel } from '../../store/sessionSelectors';
import type { ChatItem, ChatStep, ChatTurn } from '../../store/types';
import { InspectorCard } from '../inspector/InspectorCard';
import { useCopyFeedback } from '../useCopyFeedback';

const PAGE_SIZE = 30;

function summarizeTools(turns: ChatTurn[]) {
  const groups: { turn: ChatTurn; index: number; running: number; failed: boolean }[] = [];
  let total = 0;
  let active = 0;
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index]!;
    if (!turn.steps.length) continue;
    let running = 0;
    let failed = false;
    for (const step of turn.steps) {
      if (step.running) running++;
      if (step.isError) failed = true;
    }
    total += turn.steps.length;
    active += running;
    groups.push({ turn, index, running, failed });
  }
  return { groups, total, active };
}

export function Trajectory({ chat }: { chat: ChatItem | null }) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [openStep, setOpenStep] = useState<string | null>(null);
  const { groups, total, active } = useMemo(() => summarizeTools(chat?.turns ?? []), [chat?.turns]);
  const remaining = groups.length - limit;
  const partial = chat?.hasOlderTurns || chat?.hasNewerTurns;
  const counter = (
    <>
      {active > 0 && <span className="quiet-arc" style={{ width: 12, height: 12 }} />}
      <span className="tabular">{active ? active + ' 项运行中' : (partial ? '已加载 ' : '共 ') + total + ' 步'}</span>
    </>
  );
  if (!groups.length) return (
    <InspectorCard title="工具执行轨迹" icon={Path} actions={counter}>
      <p className="inspector-empty">{partial ? '当前已加载的轮次没有工具调用' : '暂无工具调用记录'}</p>
    </InspectorCard>
  );
  return (
    <section aria-label="工具执行轨迹" className="space-y-2.5">
      <h3 className="inspector-workspace-toolbar">
        <span className="inline-flex items-center gap-2"><Path size={17} className="text-[var(--dsh-accent)]" />工具执行轨迹</span>
        <span className="inspector-actions">{counter}</span>
      </h3>
      {groups.slice(0, limit).map(({ turn, index, running, failed }, position) => (
        <ToolGroup key={turn.id} turn={turn} label={turnLabel(chat, index)} latest={position === 0}
          running={running > 0} failed={failed} openStep={openStep} setOpenStep={setOpenStep} />
      ))}
      {remaining > 0 && (
        <button type="button" onClick={() => setLimit(n => n + PAGE_SIZE)}
          className="w-full py-2 dsh-key-btn dsh-text-sec text-xs font-medium">
          显示更早 {Math.min(PAGE_SIZE, remaining)} 轮（剩余 {remaining} 轮）
        </button>
      )}
    </section>
  );
}

function ToolGroup({ turn, label, latest, running, failed, openStep, setOpenStep }: {
  turn: ChatTurn;
  label: string;
  latest: boolean;
  running: boolean;
  failed: boolean;
  openStep: string | null;
  setOpenStep: (key: string | null) => void;
}) {
  const [expanded, setExpanded] = useState<boolean>();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const show = expanded ?? latest;
  const hidden = Math.max(0, turn.steps.length - limit);
  const title = attachmentSummary(turn.userText) || '对话轮次';
  return (
    <div className="inspector-list">
      <button type="button" aria-expanded={show} onClick={() => setExpanded(!show)}
        className="inspector-list-header w-full gap-2 text-left hover:bg-[var(--dsh-pill-bg)]">
        <span className="truncate" title={title}>
          <span className="dsh-text-sec tabular font-normal mr-1.5">{label}</span>{title}
        </span>
        <span className="inspector-actions">
          {running ? <span className="quiet-arc" style={{ width: 11, height: 11 }} /> :
            failed && <WarningCircle size={14} className="text-[var(--dsh-err)]" aria-label="有失败的步骤" />}
          <span className="tabular">{turn.steps.length} 步</span>
          <CaretRight size={13} className={show ? 'rotate-90' : ''} />
        </span>
      </button>
      {show && (
        <ol className="dsh-hair-t divide-y divide-[var(--dsh-hairline)]">
          {hidden > 0 && (
            <li>
              <button type="button" onClick={() => setLimit(n => n + PAGE_SIZE)}
                className="w-full py-2 text-xs dsh-key-btn text-[var(--dsh-accent)]">
                显示更早 {Math.min(PAGE_SIZE, hidden)} 步（还有 {hidden} 步）
              </button>
            </li>
          )}
          {turn.steps.slice(hidden).map((step, i) => {
            const key = turn.id + ':' + (i + hidden);
            return <ToolStep key={key} step={step} open={openStep === key}
              toggle={() => setOpenStep(openStep === key ? null : key)} />;
          })}
        </ol>
      )}
    </div>
  );
}

function ToolStep({ step, open, toggle }: { step: ChatStep; open: boolean; toggle: () => void }) {
  const { detail, running, durationMs, isError, text, toolName } = step;
  const status = running ? '运行中' : durationMs !== undefined ? durationMs + ' ms' : '';
  const info = [toolName, status, isError && '失败'].filter(Boolean).join(' · ');
  return (
    <li>
      <button type="button" className="inspector-step" onClick={toggle} disabled={!detail} aria-expanded={detail ? open : undefined}>
        {isError ? <WarningCircle size={16} className="text-[var(--dsh-err)]" /> : <TerminalWindow size={16} className="dsh-text-sec" />}
        <span className="min-w-0 flex-1">
          <span className="block font-mono truncate" title={text}>{text}</span>
          {info && <span className="block dsh-text-sec text-[11.5px] mt-0.5 truncate">{info}</span>}
        </span>
        {running && <span className="quiet-arc" style={{ width: 12, height: 12 }} />}
        {detail && <CaretRight size={13} className={open ? 'rotate-90 dsh-text-sec' : 'dsh-text-sec'} />}
      </button>
      {detail && open && <StepOutput detail={detail} />}
    </li>
  );
}

function StepOutput({ detail }: { detail: string }) {
  const { copiedKey, copyText } = useCopyFeedback();
  return (
    <div className="px-3 pb-3 space-y-1.5 dsh-tab-enter">
      <div className="flex items-center justify-between text-xs dsh-text-sec">
        <span>参数与输出</span>
        <button type="button" onClick={() => copyText('output', detail)} className="dsh-key-btn inline-flex items-center gap-1 p-1">
          {copiedKey ? <Check size={13} /> : <Copy size={13} />}
          {copiedKey ? '已复制' : '复制'}
        </button>
      </div>
      <pre className="text-[11.5px] font-mono whitespace-pre-wrap break-all rounded-lg p-2.5 max-h-56 overflow-y-auto quiet-scroll select-text bg-[var(--dsh-code-bg)]">
        {detail}
      </pre>
    </div>
  );
}
