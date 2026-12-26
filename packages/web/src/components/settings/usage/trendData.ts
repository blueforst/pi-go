import type { HostUsageReport, UsageBucket, UsageVolume } from '@pi-go/protocol';
import { colors, dayLabel, modelLabel, seriesColor, type Metric } from './format';

function blank(): UsageVolume {
  return { totalTokens: 0, totalCost: 0, requests: 0, pricedRequests: 0 };
}

/** A daily report contains all 24 hourly buckets. Don't plot future zeros
 * as an observed drop, especially when viewing a Host in another time zone. */
export function elapsedTrend({ trend, range, generatedAt, timeZone }: Pick<HostUsageReport, 'trend' | 'range' | 'generatedAt' | 'timeZone'>) {
  if (range !== 1 || !timeZone) return trend;
  try {
    const hour = Number(new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', hour: '2-digit'
    }).format(new Date(generatedAt)));
    if (!(hour >= 0 && hour < 24)) return trend;
    let end = trend.length;
    while (end > hour + 1) {
      const point = trend[end - 1]!;
      if (point.requests || point.turns || point.totalTokens) break;
      end--;
    }
    return trend.slice(0, end);
  } catch {
    return trend;
  }
}

export function trendSeries(report: Pick<HostUsageReport, 'trend' | 'models'>, metric: Metric, pinned?: string[]) {
  const models = report.models;
  // While a filter is active, preserve the model grouping across metrics.
  // Otherwise a model can silently move into or out of the aggregate line.
  const keys = models.map(m => JSON.stringify([m.provider, m.model, m.other]));
  const priority = new Map(pinned?.map((key, i) => [key, i]));
  const rank = (i: number) => priority.get(keys[i]!) ?? priority.size;
  const order = models.map((_, i) => i).sort((a, b) =>
    rank(a) - rank(b) || models[b]![metric] - models[a]![metric]);
  const visible = order.length > 5 ? 4 : order.length;
  const lines = order.slice(0, visible).map(index => ({
    key: keys[index]!, name: modelLabel(models[index]!, models), color: seriesColor(index), values: report.trend.map(blank)
  }));
  if (order.length > visible) lines.push({ key: 'other', name: '其他模型', color: colors.at(-1)!, values: report.trend.map(blank) });
  const lineByModel = new Map(order.map((id, i) => [id, Math.min(i, visible)]));
  report.trend.forEach((bucket, b) => {
    for (const [id, tokens, cost, requests, priced] of bucket.series) {
      const v = lines[lineByModel.get(id)!]!.values[b]!;
      v.totalTokens += tokens;
      v.totalCost += cost;
      v.requests += requests;
      v.pricedRequests += priced;
    }
  });
  return lines;
}

export function bucketLabel(point: UsageBucket, exact = false) {
  if (point.hour !== undefined) return String(point.hour).padStart(2, '0') + ':00';
  if (!exact) return Number(point.date.slice(5, 7)) + '月' + Number(point.date.slice(8)) + '日';
  return point.date === point.endDate ? point.date : point.date + ' – ' + dayLabel(point.endDate);
}

export function plotScale(max: number, metric: Metric) {
  // The scale is shared across the visible series. Keep the plot height for
  // actual data, even for small charges or a single call.
  return max > 0 ? max : metric === 'totalCost' ? 0.01 : 1;
}

// With equally spaced buckets, the harmonic mean gives a continuous
// tangent while keeping each Bézier segment inside its two observed values.
function tangent(left: number | undefined, y: number, right: number | undefined) {
  if (left === undefined) return (right ?? y) - y;
  if (right === undefined) return y - left;
  const a = y - left;
  const b = right - y;
  return a * b > 0 ? 2 * a * b / (a + b) : 0;
}

export function linePath(values: UsageVolume[], metric: Metric, scale: number) {
  // Keep unpriced periods as gaps, including when calculating the tangents.
  const heights = values.map(p => metric === 'totalCost' && p.requests && !p.pricedRequests
    ? undefined : 160 * (1 - p[metric] / scale));
  const step = values.length > 1 ? 800 / (values.length - 1) : 0;
  const point = (x: number, y: number) => x.toFixed(2) + ' ' + y.toFixed(2);
  let path = '';
  heights.forEach((y, i) => {
    if (y === undefined) return;
    const x = step ? step * i : 400;
    const prev = heights[i - 1];
    const next = heights[i + 1];
    if (prev === undefined) {
      path += 'M' + point(x, y) + (next === undefined ? 'h0' : '');
      return;
    }
    const start = point(x - 2 * step / 3, prev + tangent(heights[i - 2], prev, y) / 3);
    const end = point(x - step / 3, y - tangent(prev, y, next) / 3);
    path += 'C' + start + ' ' + end + ' ' + point(x, y);
  });
  return path;
}
