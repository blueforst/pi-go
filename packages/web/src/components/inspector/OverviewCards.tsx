import {
  CaretRight, Chats, Copy, FileText, FolderSimple, Gauge, GitDiff,
  Lightning, PencilSimpleLine, SlidersHorizontal, Sparkle, TerminalWindow
} from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { formatCount, formatTokenLimit } from '../../lib/format';
import { overviewPresets } from '../../lib/overviewCatalog';
import type { OverviewCardSlot, OverviewWidgetContext } from '../../lib/plugins';
import { RunningMessageChoice } from '../ui/ChoiceButtons';
import { CardLink, ContextMeter, InspectorCard, Metrics } from './InspectorCard';

function fmtDuration(ms: number): string {
  if (ms <= 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

const THINKING_LABEL_MAP: Record<string, string> = {
  off: '关',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大'
};

function SessionSummary({ chat, actions }: OverviewWidgetContext) {
  const running = chat?.status === 'running';
  return (
    <InspectorCard icon={Chats} title="会话概览" actions={
      <span className="inline-flex items-center gap-1.5">
        {running ? <span className="quiet-arc" style={{ width: 11, height: 11 }} /> :
          <span className="inspector-dot" data-online={Boolean(chat)} />}
        {running ? '运行中' : chat ? '空闲' : '未开始'}
      </span>
    }>
      <Metrics prominent items={[
        { label: '轮次', value: chat?.turnCount ?? 0 },
        { label: '步数', value: chat?.stepCount ?? 0, hint: '查看执行轨迹', onClick: () => actions.openDetailTab('trajectory') },
        { label: '耗时', value: fmtDuration(chat?.runDurationMs ?? 0) },
        { label: '改动', value: chat?.changedFileCount ?? 0, hint: '查看改动文件', onClick: () => actions.openDetailTab('changes') }
      ]} />
      {chat?.partialHistory && <p className="inspector-empty">步数、耗时和改动仅统计已加载的对话</p>}
      {chat && actions.copySessionId && (
        <button type="button" aria-label="复制会话 ID" title={`复制会话 ID\n${chat.id}`}
          onClick={actions.copySessionId} className="inspector-id">
          <span className="shrink-0">会话 ID</span>
          <bdi className="font-mono truncate">{chat.id}</bdi>
          <span className="flex items-center gap-1.5 shrink-0 text-[var(--dsh-accent)]"><Copy size={15} />复制</span>
        </button>
      )}
    </InspectorCard>
  );
}

function ContextWindow({ activeModel, chat, actions }: OverviewWidgetContext) {
  const usage = chat?.usage;
  return (
    <InspectorCard icon={Gauge} title="上下文" actions={
      <>
        {chat && <button type="button" className="dsh-key-btn" title="压缩当前上下文"
          onClick={() => actions.sendCommand('/compact')}>压缩</button>}
        <CardLink title="查看上下文详情" onClick={() => actions.openDetailTab('context')} />
      </>
    }>
      <ContextMeter used={usage?.latestInput ?? 0} limit={activeModel?.contextWindow} />
      <Metrics items={[
        { label: 'Token', value: formatCount(usage?.totalTokens ?? 0), hint: '查看用量明细', onClick: () => actions.openDetailTab('usage') },
        { label: '缓存命中', value: usage?.cacheHitRate !== undefined ? `${usage.cacheHitRate}%` : '—' },
        { label: 'TPS', value: usage?.tps ?? '—', hint: '每秒生成的 Token 数' },
        { label: '压缩次数', value: chat?.compactionCount ?? 0, hint: '查看上下文与压缩记录', onClick: () => actions.openDetailTab('context') }
      ]} />
      {chat?.partialHistory && <p className="inspector-empty">以上用量来自已加载的对话</p>}
    </InspectorCard>
  );
}

function EnvironmentRow({ label, value, hint, onClick }: {
  label: string; value: ReactNode; hint: string; onClick: () => void;
}) {
  return (
    <button type="button" className="inspector-row dsh-row" title={hint} onClick={onClick}>
      <span className="dsh-text-sec shrink-0">{label}</span>
      <span className="flex items-center min-w-0 gap-1.5">
        {value}
        <CaretRight size={12} className="shrink-0 dsh-text-ter" />
      </span>
    </button>
  );
}

function QuickSettings({ workspace, chat, activeModel, host, actions, steerMode }: OverviewWidgetContext) {
  const thinking = activeModel && (activeModel.thinkingLevels ?? []).some(level => level !== 'off')
    ? THINKING_LABEL_MAP[activeModel.thinking] || activeModel.thinking : '';
  const model = [activeModel?.name || chat?.model || '未选择', thinking].filter(Boolean).join(' · ');
  return (
    <InspectorCard title="运行环境" icon={SlidersHorizontal}>
      <div className="inspector-rows">
        <EnvironmentRow label={chat ? '会话工作区' : '工作区'} hint={workspace?.path || '管理工作区目录'}
          value={<><FolderSimple size={15} className="shrink-0 dsh-text-sec" /><span className="truncate">{workspace?.name || '未绑定'}</span></>}
          onClick={() => !host ? actions.openSheet('pair') : chat ? actions.openDetailTab('files') : actions.openSettings('workspaces')} />
        <EnvironmentRow label="模型与思考" hint={model} value={<span className="truncate">{model}</span>}
          onClick={() => actions.openSettings('models')} />
        <EnvironmentRow label="执行主机" hint={host?.detail || '连接主机'}
          value={<><span className="inspector-dot" data-online={host?.status === 'online'} /><span className="truncate">{host?.name || '未连接'}</span></>}
          onClick={() => host ? actions.openSettings('hosts') : actions.openSheet('pair')} />
        <div className="inspector-row">
          <span className="dsh-text-sec">运行中发消息</span>
          <RunningMessageChoice value={steerMode} onToggle={actions.toggleSteerMode} />
        </div>
      </div>
    </InspectorCard>
  );
}

function ChangedFiles({ chat, actions }: OverviewWidgetContext) {
  const files = chat?.changedFiles ?? [];
  const count = chat?.changedFileCount ?? 0;
  const open = () => actions.openDetailTab('changes');
  return (
    <InspectorCard title="改动文件" icon={GitDiff} actions={
      <CardLink label={count ? `${count} 个` : '工作区改动'} title="查看工作区改动" onClick={open} />
    }>
      {files.length === 0 ? (
        <p className="inspector-empty">{chat?.partialHistory ? '已加载的对话中暂无文件改动' : '当前对话暂无文件改动'}</p>
      ) : (
        <div className="inspector-rows">
          {files.slice(0, 4).map(f => (
            <button type="button" key={f.path} className="inspector-row dsh-row font-mono" title={f.path} onClick={open}>
              <span className="min-w-0 flex items-baseline gap-1.5">
                <span className="truncate">{f.name || f.path.split('/').pop()}</span>
                <span className="text-[11px] dsh-text-sec truncate">{f.dir ?? f.path.slice(0, Math.max(0, f.path.lastIndexOf('/')))}</span>
              </span>
              <span className="shrink-0 inline-flex gap-1.5 text-xs tabular">
                <span className="text-[var(--dsh-ok)]">{f.add}</span>
                {f.del !== '-0' && <span className="text-[var(--dsh-err)]">{f.del.replace('-', '−')}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </InspectorCard>
  );
}

function ModelContext({ activeModel, actions }: OverviewWidgetContext) {
  return (
    <InspectorCard icon={Sparkle} title={activeModel?.name || '模型参数与能力'} actions={
      <CardLink title="编辑模型" label="编辑" onClick={() => activeModel
        ? actions.openSettings('model-detail', activeModel.providerId, activeModel.modelId)
        : actions.openSettings('models')} />
    }>
      {activeModel ? (
        <>
          <Metrics items={[
            { label: '上下文窗口', value: formatTokenLimit(activeModel.contextWindow, '默认') },
            { label: '最大输出', value: formatTokenLimit(activeModel.maxTokens, '默认') },
            { label: '推理深度', value: THINKING_LABEL_MAP[activeModel.thinking] ?? activeModel.thinking }
          ]} />
          {(activeModel.vision || activeModel.video) && (
            <div className="inspector-row dsh-hair-t">
              <span className="dsh-text-sec">多模态</span>
              <span>{[activeModel.vision && '图片', activeModel.video && '视频'].filter(Boolean).join(' · ')}</span>
            </div>
          )}
        </>
      ) : <p className="inspector-empty">选中模型后可查看其能力和限制</p>}
    </InspectorCard>
  );
}

function RecentActivity({ chat, actions }: OverviewWidgetContext) {
  const steps = chat?.recentSteps ?? [];
  return (
    <InspectorCard title="最近工具轨迹" icon={TerminalWindow} actions={
      <CardLink label="全部" title="查看全部执行轨迹" onClick={() => actions.openDetailTab('trajectory')} />
    }>
      {steps.length ? (
        <div className="inspector-rows">
          {steps.slice(-4).reverse().map((step, i) => {
            const Icon = { read: FileText, edit: PencilSimpleLine, run: TerminalWindow, think: Sparkle }[step.kind];
            return (
              <div className="inspector-row" key={i}>
                <Icon size={15} className="dsh-text-sec shrink-0" />
                <span className="flex-1 truncate" title={step.text}>{step.text}</span>
                {step.running ? <span className="quiet-arc" aria-label="运行中" /> :
                  <span className="dsh-text-sec shrink-0 text-xs">完成</span>}
              </div>
            );
          })}
        </div>
      ) : <p className="inspector-empty">暂无工具执行记录</p>}
    </InspectorCard>
  );
}

function QuickCommands({ actions }: OverviewWidgetContext) {
  return (
    <InspectorCard title="快捷指令" icon={Lightning}>
      <div className="grid grid-cols-2 gap-1.5 pb-3">
        {[
          { cmd: '/compact', label: '压缩上下文' }, { cmd: '/fork', label: '分叉对话' },
          { cmd: '/tree', label: '查看分支树' }, { cmd: '/new', label: '新建对话' }
        ].map(item => (
          <button key={item.cmd} type="button" onClick={() => actions.sendCommand(item.cmd)}
            className="dsh-row p-2 rounded-lg text-left text-[13px] bg-[var(--dsh-pill-bg)]">
            <span className="block font-medium">{item.label}</span>
            <code className="text-[11px] dsh-text-sec">{item.cmd}</code>
          </button>
        ))}
      </div>
    </InspectorCard>
  );
}

export const BUILTIN_OVERVIEW_WIDGETS: OverviewCardSlot[] = [
  { ...overviewPresets.sessionSummary, render: SessionSummary },
  { ...overviewPresets.contextWindow, render: ContextWindow },
  { ...overviewPresets.quickSettings, render: QuickSettings },
  { ...overviewPresets.changedFiles, render: ChangedFiles },
  { ...overviewPresets.modelContext, render: ModelContext },
  { ...overviewPresets.recentActivity, render: RecentActivity },
  { ...overviewPresets.quickCommands, render: QuickCommands }
];
