import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowClockwise, CaretDown, ChartBar, Desktop, WarningCircle } from '@phosphor-icons/react';
import { type HostUsageReport, type UsageRange } from '@pi-go/protocol';
import { useAppFields, useHostInfo } from '../../../store/useAppFields';
import { useHostRequest } from '../../useHostRequest';
import { Segmented } from '../../ui/Segmented';
import { Activity } from './Activity';
import { Breakdown } from './Breakdown';
import { Summary } from './Summary';
import { Trend } from './Trend';
import { count } from './format';

const mainRanges = [{ value: 7, label: '近 7 天' }, { value: 30, label: '近 30 天' }] as const;
const moreRanges = [
  { value: 1, label: '今日' }, { value: 90, label: '近 90 天' },
  { value: 365, label: '近一年' }, { value: 'all', label: '全部' }
] as const;

function RangeBar({ range, onChange }: { range: UsageRange; onChange: (range: UsageRange) => void }) {
  const extra = moreRanges.find(item => item.value === range);
  return (
    <div className="usage-section-head usage-range-head">
      <h3>时间范围</h3>
      <div className="usage-ranges">
        <Segmented label="统计时间范围" value={range} onChange={onChange} options={mainRanges} />
        <label className="usage-extra" data-selected={Boolean(extra)} title="更多时间范围">
          {extra?.label}<CaretDown size={12} />
          <select aria-label="更多时间范围" value={extra?.value ?? ''} onChange={event => {
            const next = moreRanges.find(item => String(item.value) === event.target.value);
            if (next) onChange(next.value);
          }}>
            <option value="" disabled>更多时间范围</option>
            {moreRanges.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </label>
      </div>
    </div>
  );
}

function updateTime(report: HostUsageReport) {
  const date = new Date(report.generatedAt);
  try {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', timeZone: report.timeZone });
  } catch {
    // The Host may have a newer time-zone database than an embedded WebView.
    return report.generatedAt.slice(11, 16) + ' UTC';
  }
}

function Notes({ report }: { report: HostUsageReport }) {
  const { diagnostics: d, timeZone, range } = report;
  return (
    <details className="usage-notes dsh-text-sec text-xs leading-relaxed">
      <summary className="flex items-center gap-1 cursor-pointer font-medium w-fit">
        统计口径与数据来源 <CaretDown size={12} />
      </summary>
      <ul className="list-disc pl-5 mt-2 space-y-1">
        <li>近一年活跃 {report.calendar.length} 天，当前连续 {report.currentStreak} 天，历史最长连续 {report.longestStreak} 天。</li>
        <li>按宿主机时区 {timeZone} 统计保留的 Pi 会话，包含归档和子智能体。分叉复制的消息按 ID 与时间去重，删除或撤回后会重新计算。</li>
        <li>每条有用量的模型回复记一次调用，一轮提问可能触发多次调用。缓存命中率为缓存读取占输入、缓存读取和缓存写入之和的比例。</li>
        <li>费用取自 Pi 会话记录的美元估算值。零费用也可能源于模型未配置单价，实际扣费以供应商账单为准。</li>
        {d.duplicates > 0 && <li>已排除 {count(d.duplicates)} 条重复记录。</li>}
        {d.missingDates > 0 && <li>{count(d.missingDates)} 条记录日期缺失或异常，{range === 'all' ? '计入汇总，未计入图表' : '仅计入全部历史汇总'}。</li>}
        {d.missingUsage > 0 && <li>{count(d.missingUsage)} 条模型回复没有可统计的用量，包括未返回用量的中止请求。</li>}
      </ul>
    </details>
  );
}

function Overview({ data }: { data: HostUsageReport }) {
  const { diagnostics } = data;
  return (
    <>
      {(diagnostics.invalidEntries > 0 || diagnostics.unreadableFiles > 0) && (
        <p role="status" className="usage-warning">
          <WarningCircle size={16} className="shrink-0" />
          统计结果可能不完整，已跳过 {count(diagnostics.unreadableFiles)} 个无法读取的文件和 {count(diagnostics.invalidEntries)} 条无效记录。
        </p>
      )}
      <Summary report={data} />
      <Activity report={data} />
    </>
  );
}

function Details({ data }: { data: HostUsageReport }) {
  return (
    <>
      {data.totals.requests > 0 ? (
        <>
          <Trend report={data} />
          <Breakdown report={data} />
        </>
      ) : (
        <div className="dsh-glass-card usage-card text-center space-y-2 py-8">
          <ChartBar className="mx-auto dsh-text-ter" size={28} />
          <h3>所选时段暂无模型用量</h3>
          <p className="text-xs dsh-text-sec">可以切换时间范围，或在 Pi 完成对话后刷新。</p>
        </div>
      )}
      <Notes report={data} />
    </>
  );
}

function ConnectedUsage({ hostId, name }: { hostId: string; name: string }) {
  const [range, setRange] = useState<UsageRange>(7);
  const { usageRevision } = useAppFields('usageRevision');
  const lastRevision = useRef(usageRevision);
  const firstLoad = useRef(true);
  const { data, loading, run, error } = useHostRequest<HostUsageReport>(hostId, 120_000);
  const [unsupported, setUnsupported] = useState(false);
  const load = useCallback((refresh: boolean) => {
    void run({ method: 'host.usage', params: { range, refresh } }, next => {
      setUnsupported(!next?.totals || !Array.isArray(next.trend));
    });
  }, [run, range]);
  useEffect(() => {
    load(firstLoad.current);
    firstLoad.current = false;
  }, [load]);
  useEffect(() => {
    if (lastRevision.current === usageRevision || loading) return;
    const timer = window.setTimeout(() => {
      lastRevision.current = usageRevision;
      load(false);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [usageRevision, loading, load]);
  useEffect(() => {
    if (loading || error || !data?.nextBoundaryAt || data.range !== range) return;
    // Use the Host's elapsed time, independent of the viewer's clock and
    // time zone. No polling between calendar changes or while hidden.
    const delay = Date.parse(data.nextBoundaryAt) - Date.parse(data.generatedAt);
    if (!(delay > 0 && delay <= 26 * 3_600_000)) return;
    const timer = window.setTimeout(() => {
      if (document.visibilityState === 'visible') load(true);
    }, Math.max(1000, delay + 100));
    return () => window.clearTimeout(timer);
  }, [data, loading, error, range, load]);
  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === 'visible') load(false); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [load]);
  const report = !unsupported && (!error || data?.range === range) ? data : null;
  const switching = report && report.range !== range;
  const failure = unsupported ? '此宿主机暂不支持使用统计，请先更新 Host。' : error;
  return (
    <div className="usage-view" aria-busy={loading}>
      <div className="usage-head">
        <div className="flex items-center gap-2 min-w-0">
          <Desktop size={17} className="shrink-0 dsh-text-sec" />
          <strong className="truncate text-sm font-semibold" title={name}>{name}</strong>
          {report && (
            <span className="text-[11.5px] dsh-text-sec whitespace-nowrap shrink-0" title={report.timeZone}>
              {updateTime(report)} 更新
            </span>
          )}
        </div>
        <button type="button" onClick={() => load(true)} disabled={loading}
          className="usage-refresh dsh-glass-pill rounded-full inline-flex items-center justify-center gap-1 px-3 h-8 text-xs pressable"
          aria-label="刷新使用统计" title="重新读取宿主机会话记录">
          <ArrowClockwise size={14} className={loading ? 'animate-spin' : ''} /> 刷新
        </button>
      </div>
      {failure && (
        <div className="usage-warning" role="alert">
          <WarningCircle size={16} className="shrink-0" />
          <span className="break-all">{report ? '刷新失败，保留上次统计。' : ''}{failure}</span>
          <button type="button" className="underline ml-auto shrink-0" onClick={() => load(true)}>重试</button>
        </div>
      )}
      {report && <Overview data={report} />}
      <RangeBar range={range} onChange={setRange} />
      {report && (
        <div className={switching ? 'usage-content usage-pending' : 'usage-content'}>
          <Details data={report} />
        </div>
      )}
      {!report && !failure && (
        <div role="status" className="usage-card dsh-glass-card flex justify-center items-center min-h-48 gap-2 text-xs dsh-text-sec">
          <span className="quiet-arc" /> 正在读取宿主机会话历史…
        </div>
      )}
    </div>
  );
}

export function UsagePage() {
  const host = useHostInfo();
  const { connectedHostId, setActiveSheet } = useAppFields('connectedHostId', 'setActiveSheet');
  if (!host || connectedHostId !== host.id) {
    return (
      <div className="dsh-glass-card rounded-2xl p-8 text-center space-y-3 text-sm">
        <Desktop size={30} className="mx-auto dsh-text-ter" />
        <p>连接宿主机后即可查看本机的费用与 Token 用量。</p>
        <button type="button" className="dsh-accent-btn h-8 rounded-full text-xs px-4" onClick={() => setActiveSheet('pair')}>
          连接宿主机
        </button>
      </div>
    );
  }
  return <ConnectedUsage key={host.id} hostId={host.id} name={host.name} />;
}
