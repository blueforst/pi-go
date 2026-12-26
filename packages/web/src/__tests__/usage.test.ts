import { describe, expect, it } from 'vitest';
import type { HostUsageReport, UsageActivity, UsageBreakdown } from '@pi-go/protocol';
import { buildActivity } from '../components/settings/usage/calendar';
import { cost, percent, usd } from '../components/settings/usage/format';
import { elapsedTrend, linePath, plotScale, trendSeries } from '../components/settings/usage/trendData';

const day = (date: string, n: number): UsageActivity => ({
  date, requests: n, turns: n, pricedRequests: n, totalTokens: n * 100, totalCost: n * 0.5
});

describe('usage activity in the Host time zone', () => {
  it('keeps calendar dates independent of the viewing browser through a leap year', () => {
    const events = [day('2024-02-29', 1), day('2024-03-01', 2), day('2024-03-04', 3)];
    const daily = buildActivity('2024-03-04', events, 'daily');
    expect(daily.points).toHaveLength(365);
    expect(daily.points.at(-1)).toMatchObject({ date: '2024-03-04', totalTokens: 300 });
    expect(daily.points.at(-5)).toMatchObject({ date: '2024-02-29', totalTokens: 100 });
    const weeks = buildActivity('2024-03-04', events, 'weekly');
    expect(weeks.points).toHaveLength(53);
    expect(weeks.points.at(-2)).toMatchObject({ date: '2024-02-26', endDate: '2024-03-03', totalTokens: 300 });
    expect(weeks.points.at(-1)).toMatchObject({ date: '2024-03-04', endDate: '2024-03-04', totalTokens: 300 });
    const sum = buildActivity('2024-03-04', events, 'cumulative');
    expect(sum.points.at(-1)).toMatchObject({ totalTokens: 600, turns: 6, totalCost: 3 });
    expect(sum.points.at(-2)).toMatchObject({ totalTokens: 300, turns: 3, totalCost: 1.5 });
  });

  it('distinguishes zero, unknown and very small fees', () => {
    expect(usd(0)).toBe('$0.00');
    expect(usd(0.00072)).toBe('$0.00072');
    expect(usd(1e-10)).not.toBe('$0.00');
    expect(cost({ ...day('2026-01-01', 2), pricedRequests: 0 })).toBe('未计价');
    expect(percent(0, 0)).toBe('—');
    expect(percent(1, 8)).toBe('12.5%');
  });

  it('keeps model totals and distinguishes equal model names under multiple providers', () => {
    const models: UsageBreakdown[] = Array.from({ length: 9 }, (_, i) => ({
      provider: 'p' + i, model: 'same', totalTokens: 10 + i, totalCost: 10 - i, requests: 1,
      input: 10 + i, output: 0, cacheRead: 0, cacheWrite: 0, pricedRequests: 1
    }));
    const report = {
      models,
      trend: [{ ...day('2026-03-01', 9), endDate: '2026-03-01', series: models.map((m, i) => [i, m.totalTokens, m.totalCost, 1, 1]) }]
    } as HostUsageReport;
    const lines = trendSeries(report, 'totalTokens');
    expect(lines).toHaveLength(5);
    expect(lines[0]?.name).toBe('p8/same');
    expect(lines[4]?.name).toBe('其他模型');
    expect(lines.reduce((n, l) => n + l.values[0]!.totalTokens, 0)).toBe(126);
    expect(trendSeries(report, 'totalCost')[0]?.name).toBe('p0/same');
    const filtered = trendSeries(report, 'totalCost', lines.map(line => line.key));
    expect(filtered.map(line => line.name)).toEqual(lines.map(line => line.name));
    expect(filtered[0]?.values[0]?.totalCost).toBe(2);
    expect(filtered.at(-1)?.values[0]?.totalCost).toBe(40);
  });

  it('keeps each model color when the cost and call rankings differ from token ranking', () => {
    const fields = { input: 50, output: 0, cacheRead: 0, cacheWrite: 0, pricedRequests: 1 };
    const report = {
      models: [
        { ...fields, provider: 'a', model: 'one', input: 80, totalTokens: 80, totalCost: 1, requests: 1 },
        { ...fields, provider: 'b', model: 'two', totalTokens: 50, totalCost: 3, requests: 4 }
      ], trend: []
    };
    const tokens = trendSeries(report, 'totalTokens');
    for (const metric of ['totalCost', 'requests'] as const) {
      const sorted = trendSeries(report, metric);
      expect(sorted[0]?.name).toBe('two');
      expect(sorted[0]?.color).toBe(tokens[1]?.color);
      expect(sorted[1]?.color).toBe(tokens[0]?.color);
    }
  });

  it('ends hourly trends in the Host timezone, retaining observations if its clock moved back', () => {
    const trend = Array.from({ length: 24 }, (_, hour) => ({
      ...day('2026-12-26', 0), hour, endDate: '2026-12-26', series: []
    }));
    const report = {
      generatedAt: '2026-12-25T16:05:00Z', timeZone: 'Asia/Shanghai', range: 1 as const, trend
    };
    expect(elapsedTrend(report)).toHaveLength(1);
    expect(elapsedTrend({ ...report, generatedAt: '2026-12-26T08:34:00Z' })).toHaveLength(17);
    expect(elapsedTrend({ ...report, timeZone: 'Unknown/Future' })).toBe(trend);
    expect(elapsedTrend({ ...report, range: 7 })).toBe(trend);
    trend[3]!.requests = 1;
    expect(elapsedTrend(report)).toHaveLength(4);
  });

  it('smooths through the samples without extra peaks or negative usage', () => {
    const data = [0, 0, 1, 10, 9, 0, 10, 0, 3].map(n => day('', n));
    const path = linePath(data, 'requests', 10);
    const [start, ...segments] = path.split('C');
    expect(start).toBe('M0.00 160.00');
    expect(segments).toHaveLength(data.length - 1);
    let previousSlope: number | undefined;
    segments.forEach((part, i) => {
      const [, a, , b, x, y] = part.split(' ').map(Number);
      const y0 = 160 - 16 * data[i]!.requests;
      expect([x, y]).toEqual([(i + 1) * 100, 160 - 16 * data[i + 1]!.requests]);
      for (const control of [a, b]) {
        expect(control).toBeGreaterThanOrEqual(Math.min(y0, y!));
        expect(control).toBeLessThanOrEqual(Math.max(y0, y!));
      }
      if (previousSlope !== undefined) expect(a! - y0).toBeCloseTo(previousSlope, 1);
      previousSlope = y! - b!;
    });
    expect(linePath([day('', 0)], 'requests', 4)).toBe('M400.00 160.00h0');
  });

  it('breaks the cost line at missing quotes and keeps a finite axis for an empty day', () => {
    const data = [day('1', 1), { ...day('2', 1), pricedRequests: 0 }, day('3', 2)];
    expect(linePath(data, 'totalCost', 1)).toBe('M0.00 80.00h0M800.00 0.00h0');
    expect(linePath(data, 'totalTokens', 200).match(/M/g)).toHaveLength(1);
    expect(plotScale(0, 'totalTokens')).toBeGreaterThan(0);
    expect(plotScale(0.000000123, 'totalCost')).toBeGreaterThanOrEqual(0.000000123);
  });
});
