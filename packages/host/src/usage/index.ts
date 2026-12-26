import { USAGE_RANGES, type HostUsageReport, type UsageRange } from '@pi-go/protocol';
import { localDay, scanUsage, usageReport } from './aggregate.js';
import { SessionUsageReader } from './sessionRows.js';

/** One on-demand scan per Host, shared by all paired devices and date ranges. */
export class HostUsageIndex {
  private readonly reader: SessionUsageReader;
  private readonly reports = new Map<UsageRange, HostUsageReport>();
  private pending?: ReturnType<typeof scanUsage>;
  private cached?: Awaited<ReturnType<typeof scanUsage>>;

  constructor(root: string, private readonly clock = () => new Date()) {
    this.reader = new SessionUsageReader(root);
  }

  async report(range: UsageRange = 30, refresh = false) {
    if (!USAGE_RANGES.includes(range)) throw new Error('无效的使用统计时间范围');
    const now = this.clock();
    const age = this.cached ? now.getTime() - Date.parse(this.cached.generatedAt) : Infinity;
    if (!this.pending && (refresh || age < 0 || age >= 30_000 || this.cached?.today !== localDay(now))) {
      this.pending = scanUsage(this.reader, now)
        .then(snapshot => {
          this.reports.clear();
          this.cached = snapshot;
          return snapshot;
        })
        .finally(() => { this.pending = undefined; });
    }
    const snapshot = this.pending ? await this.pending : this.cached!;
    const report = this.reports.get(range) ?? usageReport(snapshot, range);
    this.reports.set(range, report);
    return report;
  }
}
