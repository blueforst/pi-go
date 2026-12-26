import type { UsageActivity, UsageBreakdown, UsageVolume } from '@pi-go/protocol';

export type Metric = 'totalTokens' | 'totalCost' | 'requests';
export const metrics = [
  { value: 'totalTokens', label: 'Token' }, { value: 'totalCost', label: '费用' }, { value: 'requests', label: '调用' }
] as const;

const whole = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
const compact = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 2 });
export const count = (n: number) => whole.format(n);
export const short = (n: number) => n >= 10_000 ? compact.format(n) : count(n);
export const percent = (n: number, total: number) => total ? (100 * n / total).toFixed(1) + '%' : '—';
export const dayLabel = (date: string) => date.slice(5).replace('-', '/');

export function usd(value: number, exact = false) {
  if (value > 0 && value < 1e-8) return '< $0.00000001';
  const digits = exact ? 8 : value >= 1 || value === 0 ? 2 : Math.min(8, 2 - Math.floor(Math.log10(value)));
  return '$' + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: digits });
}

export function cost(usage: UsageVolume, exact = false) {
  return usage.pricedRequests || !usage.requests ? usd(usage.totalCost, exact) : '未计价';
}

export function metricValue(metric: Metric, usage: UsageVolume, exact = false) {
  return metric === 'totalCost' ? cost(usage, exact) : (exact ? count : short)(usage[metric]);
}

export function modelLabel(item: UsageBreakdown, models: UsageBreakdown[]) {
  if (!item.model) return item.provider;
  return models.some(m => m !== item && m.model === item.model) ? item.provider + '/' + item.model : item.model;
}

export const colors = ['var(--usage-blue)', 'var(--usage-green)', 'var(--usage-purple)', '#df912d', '#159eb7', '#ce678d', '#8291a8'];

// The Host gives each model a fixed index in a report. Sorting by cost or
// request count should not swap its color with a different model.
export function seriesColor(index: number) {
  if (index < colors.length - 1) return colors[index]!;
  return 'hsl(' + Math.round((index * 137.508) % 360) + ' 62% 48%)';
}

export function summarizeActivity(day: UsageActivity) {
  return `${count(day.totalTokens)} Token · ${count(day.turns)} 轮 · ${cost(day, true)}`;
}
