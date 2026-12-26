/** Pi's input tokens exclude cache reads and writes. Costs are in USD, at
 * the prices recorded in each response, never current catalog prices. */
export interface RecordedUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost?: number;
}

function amount(value: unknown) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER ? n : undefined;
}

function count(value: unknown) {
  const n = amount(value);
  return n !== undefined && Number.isInteger(n) ? n : 0;
}

const tokenFields = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

function readCost(raw: unknown, counts: RecordedUsage): number | undefined {
  if (!raw || typeof raw !== 'object') return amount(raw);
  const prices = raw as Record<string, unknown>;
  const total = amount(prices.total);
  if (total !== undefined) return total;
  let sum: number | undefined;
  for (const field of tokenFields) {
    const value = amount(prices[field]);
    // Do not claim a partial quote is the total for a paid request.
    if (value === undefined && counts[field] > 0) return undefined;
    if (value !== undefined) sum = (sum ?? 0) + value;
  }
  return sum;
}

export function readPiUsage(raw: unknown): RecordedUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const input = count(u.input);
  const output = count(u.output);
  const cacheRead = count(u.cacheRead);
  const cacheWrite = count(u.cacheWrite);
  const totalTokens = count(u.totalTokens) || input + output + cacheRead + cacheWrite;
  const result = { input, output, cacheRead, cacheWrite, totalTokens };
  const cost = readCost(u.cost, result);
  if (!totalTokens && !cost) return undefined;
  return cost === undefined ? result : { ...result, cost };
}

export const USAGE_RANGES = [1, 7, 30, 90, 365, 'all'] as const;
export type UsageRange = typeof USAGE_RANGES[number];

export interface UsageVolume {
  totalTokens: number;
  totalCost: number;
  requests: number;
  pricedRequests: number;
}

export interface UsageTotals extends UsageVolume {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface UsageBreakdown extends UsageTotals {
  provider: string;
  model?: string;
  other?: boolean;
}

export interface UsageActivity extends UsageVolume {
  /** Calendar dates are YYYY-MM-DD in the Host's time zone. */
  date: string;
  turns: number;
}

export interface UsageBucket extends UsageActivity {
  endDate: string;
  hour?: number;
  /** Sparse per-model points in the order of HostUsageReport.models. */
  series: [model: number, totalTokens: number, totalCost: number, requests: number, pricedRequests: number][];
}

export interface HostUsageReport {
  generatedAt: string;
  /** Next Host-local hour for today, midnight for longer ranges. */
  nextBoundaryAt?: string;
  timeZone: string;
  range: UsageRange;
  startDate: string;
  endDate: string;
  totals: UsageTotals;
  sessions: number;
  turns: number;
  activeDays: number;
  peakDay?: UsageActivity;
  /** Activity and streaks are independent of the chart range. */
  calendar: UsageActivity[];
  currentStreak: number;
  longestStreak: number;
  trend: UsageBucket[];
  models: UsageBreakdown[];
  providers: UsageBreakdown[];
  diagnostics: {
    unreadableFiles: number;
    invalidEntries: number;
    missingDates: number;
    duplicates: number;
    missingUsage: number;
  };
}
