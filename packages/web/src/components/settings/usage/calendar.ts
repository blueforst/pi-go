import type { UsageActivity } from '@pi-go/protocol';

export type CalendarMode = 'daily' | 'weekly' | 'cumulative';
export type ActivityPoint = UsageActivity & { endDate: string };
const millis = 86_400_000;

function empty(date: string): ActivityPoint {
  return { date, endDate: date, requests: 0, turns: 0, pricedRequests: 0, totalTokens: 0, totalCost: 0 };
}

// Use UTC only as a date-only calendar, without reinterpreting a Host date
// in the viewing device's time zone.
export function buildActivity(endDate: string, calendar: UsageActivity[], mode: CalendarMode) {
  const byDate = new Map(calendar.map(d => [d.date, d]));
  const start = Date.parse(endDate + 'T00:00:00Z') - 364 * millis;
  const padding = (new Date(start).getUTCDay() + 6) % 7;
  const columns = Math.ceil((365 + padding) / 7);
  const points: ActivityPoint[] = [];
  const months: Array<{ label: string; column: number }> = [];
  let summed: ActivityPoint | undefined;
  for (let i = 0; i < 365; i++) {
    const date = new Date(start + millis * i).toISOString().slice(0, 10);
    const column = Math.floor((i + padding) / 7);
    if (date.endsWith('-01') && column < columns - 1) months.push({ label: Number(date.slice(5, 7)) + '月', column });
    const day = byDate.get(date) ?? empty(date);
    if (mode === 'daily') {
      points.push({ ...day, endDate: date });
      continue;
    }
    if (!summed || (mode === 'weekly' && (i + padding) % 7 === 0)) summed = empty(date);
    summed.endDate = date;
    summed.turns += day.turns;
    summed.requests += day.requests;
    summed.pricedRequests += day.pricedRequests;
    summed.totalTokens += day.totalTokens;
    summed.totalCost += day.totalCost;
    if (i === 364 || (i + padding) % 7 === 6) points.push({ ...summed });
  }
  const max = Math.max(...points.map(p => p.totalTokens), 1);
  return { points, columns, months, padding, max };
}
