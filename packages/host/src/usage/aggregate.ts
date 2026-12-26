import { setImmediate as yieldToHost } from 'node:timers/promises';
import type {
  HostUsageReport, UsageActivity, UsageBreakdown, UsageBucket, UsageRange, UsageTotals
} from '@pi-go/protocol';
import type { SessionUsageReader, UsageRow } from './sessionRows.js';

const DAY_MS = 86_400_000;
const MAX_GROUPS = 80;

// Use Host-local calendar days. Doing arithmetic on an ordinal instead of a
// local timestamp avoids losing or repeating a day at a DST transition.
export function localDay(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
}
const iso = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);

function empty(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, totalCost: 0, requests: 0, pricedRequests: 0 };
}

function add(target: UsageTotals, item: UsageTotals) {
  target.input += item.input;
  target.output += item.output;
  target.cacheRead += item.cacheRead;
  target.cacheWrite += item.cacheWrite;
  target.totalTokens += item.totalTokens;
  target.totalCost += item.totalCost;
  target.requests += item.requests;
  target.pricedRequests += item.pricedRequests;
}

class Group {
  readonly totals = empty();
  readonly sessions = new Set<number>();
  readonly models = new Map<string, UsageBreakdown>();
  turns = 0;

  include(session: number, row: UsageRow) {
    this.sessions.add(session);
    const { usage, provider, model } = row;
    if (!usage || !provider || !model) {
      this.turns++;
      return;
    }
    const key = JSON.stringify([provider, model]);
    let item = this.models.get(key);
    if (!item) {
      item = { ...empty(), provider, model };
      this.models.set(key, item);
    }
    const volume = {
      input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
      totalTokens: usage.totalTokens, requests: 1, totalCost: usage.cost ?? 0, pricedRequests: usage.cost === undefined ? 0 : 1
    };
    add(item, volume);
    add(this.totals, volume);
  }

  merge(other: Group) {
    this.turns += other.turns;
    for (const id of other.sessions) this.sessions.add(id);
    for (const [key, value] of other.models) {
      const target = this.models.get(key);
      if (target) add(target, value);
      else this.models.set(key, { ...value });
    }
    add(this.totals, other.totals);
  }

  activity(day: number): UsageActivity {
    const { totalTokens, totalCost, requests, pricedRequests } = this.totals;
    return { date: iso(day), turns: this.turns, totalTokens, totalCost, requests, pricedRequests };
  }
}

function groupAt(map: Map<number, Group>, index: number) {
  let group = map.get(index);
  if (!group) {
    group = new Group();
    map.set(index, group);
  }
  return group;
}

export async function scanUsage(reader: SessionUsageReader, now: Date) {
  const today = localDay(now);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const days = new Map<number, Group>();
  const hours = new Map<number, Group>();
  const undated = new Group();
  const diagnostics = { unreadableFiles: 0, invalidEntries: 0, duplicates: 0, missingUsage: 0, missingDates: 0 };
  const seen = new Set<string>();
  let session = 0;
  diagnostics.unreadableFiles = await reader.scan(async file => {
    session++;
    diagnostics.invalidEntries += file.invalidEntries;
    diagnostics.missingUsage += file.missingUsage;
    let processed = 0;
    for (const row of file.rows) {
      if (++processed % 2048 === 0) await yieldToHost();
      // Pi copies these entries verbatim on fork, but rewrites parentId.
      // Do not deduplicate by text, price or token count.
      if (row.id && row.time) {
        const key = row.time + (row.usage ? ':a:' : ':u:') + row.id;
        if (seen.has(key)) {
          diagnostics.duplicates++;
          continue;
        }
        seen.add(key);
      }
      const date = new Date(row.time);
      const day = localDay(date);
      if (!row.time || day > today) {
        diagnostics.missingDates++;
        undated.include(session, row);
        continue;
      }
      groupAt(days, day).include(session, row);
      if (day === today) groupAt(hours, date.getHours()).include(session, row);
    }
  });
  return { today, days, hours, undated, diagnostics, generatedAt: now.toISOString(), timeZone };
}

function breakdown(map: Map<string, UsageBreakdown>) {
  const sorted = [...map.entries()].sort((a, b) => b[1].totalTokens - a[1].totalTokens ||
    b[1].totalCost - a[1].totalCost || a[0].localeCompare(b[0]));
  const index = new Map<string, number>();
  const items: UsageBreakdown[] = [];
  for (const [key, value] of sorted) {
    if (items.length < MAX_GROUPS) {
      index.set(key, items.length);
      items.push(value);
    } else {
      index.set(key, MAX_GROUPS);
      const rest = items[MAX_GROUPS] ??= { ...empty(), provider: '其他', other: true };
      add(rest, value);
    }
  }
  return { index, items };
}

function providerGroups(models: Map<string, UsageBreakdown>) {
  const providers = new Map<string, UsageBreakdown>();
  for (const item of models.values()) {
    let target = providers.get(item.provider);
    if (!target) {
      target = { ...empty(), provider: item.provider };
      providers.set(item.provider, target);
    }
    add(target, item);
  }
  return breakdown(providers).items;
}

function series(group: Group, models: Map<string, number>): UsageBucket['series'] {
  const points = new Map<number, UsageBucket['series'][number]>();
  for (const [key, m] of group.models) {
    const i = models.get(key)!;
    const point = points.get(i);
    if (!point) points.set(i, [i, m.totalTokens, m.totalCost, m.requests, m.pricedRequests]);
    else {
      point[1] += m.totalTokens;
      point[2] += m.totalCost;
      point[3] += m.requests;
      point[4] += m.pricedRequests;
    }
  }
  return [...points.values()];
}

type Snapshot = Awaited<ReturnType<typeof scanUsage>>;

export function usageReport(snapshot: Snapshot, range: UsageRange): HostUsageReport {
  const { today, days, hours, undated, diagnostics, generatedAt, timeZone } = snapshot;
  const dates = [...days.keys()].sort((a, b) => a - b);
  const start = range === 'all' ? dates[0] ?? today : today - range + 1;
  const total = new Group();
  const calendar: UsageActivity[] = [];
  let streak = 0;
  let longestStreak = 0;
  let previous: number | undefined;
  let activeDays = 0;
  let peakDay: UsageActivity | undefined;
  for (const day of dates) {
    const group = days.get(day)!;
    streak = previous === day - 1 ? streak + 1 : 1;
    previous = day;
    longestStreak = Math.max(longestStreak, streak);
    const activity = group.activity(day);
    if (day > today - 365) calendar.push(activity);
    if (day < start) continue;
    activeDays++;
    if (!peakDay || peakDay.totalTokens < activity.totalTokens) peakDay = activity;
    total.merge(group);
  }
  if (range === 'all') total.merge(undated);
  const { items: models, index } = breakdown(total.models);
  const trend: UsageBucket[] = [];
  if (range === 1) {
    for (let h = 0; h < 24; h++) {
      const group = hours.get(h) ?? new Group();
      trend.push({ ...group.activity(today), hour: h, endDate: iso(today), series: series(group, index) });
    }
  } else {
    // Keep long histories bounded on the encrypted channel and in the UI.
    const span = today - start + 1;
    const step = span <= 90 ? 1 : span <= 365 ? 7 : Math.ceil(span / 60);
    const buckets = new Map<number, Group>();
    for (const day of dates) {
      if (day >= start) groupAt(buckets, Math.floor((day - start) / step)).merge(days.get(day)!);
    }
    for (let i = 0; i * step < span; i++) {
      const day = start + i * step;
      const group = buckets.get(i) ?? new Group();
      trend.push({
        ...group.activity(day), endDate: iso(Math.min(today, day + step - 1)), series: series(group, index)
      });
    }
  }
  // Let the Host resolve local calendar changes, including 23/25-hour days.
  const next = new Date(generatedAt);
  next.setHours(range === 1 ? next.getHours() + 1 : 24, 0, 0, 0);
  return {
    generatedAt, nextBoundaryAt: next.toISOString(), timeZone, range, startDate: iso(start), endDate: iso(today),
    totals: total.totals, sessions: total.sessions.size, turns: total.turns, activeDays, peakDay, calendar,
    currentStreak: previous !== undefined && previous >= today - 1 ? streak : 0, longestStreak,
    trend, models, providers: providerGroups(total.models), diagnostics
  };
}
