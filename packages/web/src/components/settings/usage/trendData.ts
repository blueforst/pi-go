import type { HostUsageReport, UsageBucket, UsageVolume } from '@pi-go/protocol';
import { colors, dayLabel, modelLabel, type Metric } from './format';

function blank(): UsageVolume {
  return { totalTokens: 0, totalCost: 0, requests: 0, pricedRequests: 0 };
}

export function trendSeries(report: HostUsageReport, metric: Metric) {
  const models = report.models;
  const order = models.map((_, i) => i).sort((a, b) => models[b]![metric] - models[a]![metric]);
  const visible = order.length > 5 ? 4 : order.length;
  const lines = order.slice(0, visible).map((index, rank) => ({
    name: modelLabel(models[index]!, models), color: colors[rank]!, values: report.trend.map(blank)
  }));
  if (order.length > visible) lines.push({ name: '其他模型', color: colors.at(-1)!, values: report.trend.map(blank) });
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
  if (!exact) return dayLabel(point.date);
  return point.date === point.endDate ? point.date : point.date + ' – ' + dayLabel(point.endDate);
}

export function plotScale(max: number, metric: Metric) {
  if (max <= 0) return metric === 'totalCost' ? 0.04 : 4;
  const magnitude = 10 ** Math.floor(Math.log10(max / 4));
  const step = ([1, 2, 2.5, 5, 10].find(n => n * magnitude >= max / 4) ?? 10) * magnitude;
  return 4 * (metric === 'totalCost' ? step : Math.ceil(step));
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
