import { USAGE_RANGES, type HostUsageReport, type UsageRange } from '@pi-go/protocol';
import { scanUsage, usageReport } from './aggregate.js';
import { localDay, SessionUsageReader } from './sessionRows.js';

interface SnapshotCache {
  generation: number;
  verifiedAt: number;
  snapshot: Awaited<ReturnType<typeof scanUsage>>;
  reports: Map<UsageRange, HostUsageReport>;
}

/** One on-demand scan per Host, shared by all paired devices and date ranges. */
export class HostUsageIndex {
  private readonly reader: SessionUsageReader;
  private generation = 0;
  private cached?: SnapshotCache;
  private pending?: { generation: number; live: boolean; read: Promise<SnapshotCache> };

  constructor(root: string, private readonly clock = () => new Date()) {
    this.reader = new SessionUsageReader(root);
  }

  invalidate() {
    // Do not rescan a potentially large history unless a client is viewing it.
    this.generation++;
  }

  async report(range: UsageRange = 30, refresh = false) {
    if (!USAGE_RANGES.includes(range)) throw new Error('无效的使用统计时间范围');
    while (this.pending && (this.pending.generation !== this.generation || (refresh && this.pending.live))) {
      // New activity or a manual refresh can overtake a live scan. Serialize
      // access to its reader before starting a more recent or complete scan.
      await this.pending.read.catch(() => undefined);
    }
    const now = this.clock();
    const cache = this.cached;
    const age = cache ? now.getTime() - cache.verifiedAt : Infinity;
    const recent = cache && age >= 0 && age < 30_000 && now.getTime() >= Date.parse(cache.snapshot.generatedAt);
    if (!this.pending && (refresh || cache?.generation !== this.generation ||
        !recent || cache.snapshot.today !== localDay(now) ||
        (range === 1 && new Date(cache.snapshot.generatedAt).getHours() !== now.getHours()))) {
      const generation = this.generation;
      // Only reuse prior rows after live activity. Never extend the original
      // 30-second verification window, even with continuous completions.
      const live = !refresh && !!recent && cache.generation !== generation;
      const verifiedAt = live ? cache.verifiedAt : now.getTime();
      const read = scanUsage(this.reader, now, live)
        .then(snapshot => {
          const result: SnapshotCache = { generation, verifiedAt, snapshot, reports: new Map() };
          this.cached = result;
          return result;
        })
        .finally(() => { this.pending = undefined; });
      this.pending = { generation, live, read };
    }
    const current = this.pending ? await this.pending.read : cache!;
    const report = current.reports.get(range) ?? usageReport(current.snapshot, range);
    current.reports.set(range, report);
    return report;
  }
}
