import { USAGE_RANGES, type HostUsageReport, type UsageRange } from '@pi-go/protocol';
import { localDay, scanUsage, usageReport } from './aggregate.js';
import { SessionUsageReader } from './sessionRows.js';

interface SnapshotCache {
  generation: number;
  snapshot: Awaited<ReturnType<typeof scanUsage>>;
  reports: Map<UsageRange, HostUsageReport>;
}

/** One on-demand scan per Host, shared by all paired devices and date ranges. */
export class HostUsageIndex {
  private readonly reader: SessionUsageReader;
  private generation = 0;
  private cached?: SnapshotCache;
  private pending?: { generation: number; read: Promise<SnapshotCache> };

  constructor(root: string, private readonly clock = () => new Date()) {
    this.reader = new SessionUsageReader(root);
  }

  invalidate() {
    // Do not rescan a potentially large history unless a client is viewing it.
    this.generation++;
  }

  async report(range: UsageRange = 30, refresh = false) {
    if (!USAGE_RANGES.includes(range)) throw new Error('无效的使用统计时间范围');
    if (this.pending && this.pending.generation !== this.generation) {
      // A completion or rewind raced the previous scan. Wait for its reader
      // before starting the next scan, without reusing its outdated snapshot.
      await this.pending.read.catch(() => undefined);
    }
    const now = this.clock();
    const cache = this.cached;
    const age = cache ? now.getTime() - Date.parse(cache.snapshot.generatedAt) : Infinity;
    if (!this.pending && (refresh || cache?.generation !== this.generation ||
        age < 0 || age >= 30_000 || cache.snapshot.today !== localDay(now) ||
        (range === 1 && new Date(cache.snapshot.generatedAt).getHours() !== now.getHours()))) {
      const generation = this.generation;
      const read = scanUsage(this.reader, now)
        .then(snapshot => {
          const result: SnapshotCache = { generation, snapshot, reports: new Map() };
          this.cached = result;
          return result;
        })
        .finally(() => { this.pending = undefined; });
      this.pending = { generation, read };
    }
    const current = this.pending ? await this.pending.read : cache!;
    const report = current.reports.get(range) ?? usageReport(current.snapshot, range);
    current.reports.set(range, report);
    return report;
  }
}
