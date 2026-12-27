import { Worker } from 'node:worker_threads';
import { USAGE_RANGES, type HostUsageReport, type UsageRange } from '@pi-go/protocol';
import { HostUsageIndex } from './index.js';

const IDLE_MS = 120_000;

export interface UsageRequest {
  id: number;
  range: UsageRange;
  refresh: boolean;
  invalidated: boolean;
}

export type UsageReply = { id: number } & ({ data: HostUsageReport } | { error: string });
export type UsageReader = Pick<HostUsageIndex, 'report' | 'invalidate'> & { close?(): Promise<void> };

interface Pending {
  range: UsageRange;
  resolve: (report: HostUsageReport) => void;
  reject: (error: Error) => void;
}

function startWorker(root: string) {
  return new Worker(new URL('./worker.js', import.meta.url), { workerData: root, execArgv: [] });
}

/** Parse large JSONL histories off the chat event loop. Start one reader only
 * on demand, share its cache across clients and free it after the page idles. */
export class UsageService implements UsageReader {
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  private readonly pending = new Map<number, Pending>();
  // Keep completed results in the worker only. Concurrent clients can
  // share one structured clone of the same in-flight report.
  private readonly reads = new Map<UsageRange, { id: number; refresh: boolean; result: Promise<HostUsageReport> }>();
  private nextId = 0;
  private dirty = false;

  constructor(private readonly root: string, private readonly start = startWorker) {}

  invalidate() {
    this.dirty = true;
    this.reads.clear();
  }

  async report(range: UsageRange = 30, refresh = false): Promise<HostUsageReport> {
    if (!USAGE_RANGES.includes(range)) throw new Error('无效的使用统计时间范围');
    const current = this.reads.get(range);
    if (current && (!refresh || current.refresh)) return current.result;

    const worker = this.worker ?? this.open();
    clearTimeout(this.idle);
    worker.ref();
    const id = ++this.nextId;
    const result = new Promise<HostUsageReport>((resolve, reject) => {
      this.pending.set(id, { range, resolve, reject });
    });
    this.reads.set(range, { id, refresh, result });
    try {
      worker.postMessage({ id, range, refresh, invalidated: this.dirty } satisfies UsageRequest);
      this.dirty = false;
    } catch (error) {
      this.fail(worker, error);
    }
    return result;
  }

  private open() {
    const worker = this.start(this.root);
    this.worker = worker;
    worker.on('message', (reply: UsageReply) => {
      const pending = this.pending.get(reply.id);
      if (worker !== this.worker || !pending) return;
      this.pending.delete(reply.id);
      if (this.reads.get(pending.range)?.id === reply.id) this.reads.delete(pending.range);
      if ('error' in reply) pending.reject(new Error(reply.error));
      else pending.resolve(reply.data);
      if (!this.pending.size) {
        worker.unref();
        this.idle = setTimeout(() => { void this.close(); }, IDLE_MS);
        this.idle.unref();
      }
    });
    worker.on('error', error => this.fail(worker, error));
    worker.on('messageerror', error => this.fail(worker, error));
    worker.on('exit', code => this.fail(worker, new Error('exit ' + code)));
    return worker;
  }

  private fail(worker: Worker, error: unknown) {
    if (worker !== this.worker) return;
    console.warn('[pi-go] 无法读取使用统计', String(error));
    void this.close();
  }

  async close() {
    clearTimeout(this.idle);
    const worker = this.worker;
    this.worker = undefined;
    this.reads.clear();
    for (const { reject } of this.pending.values()) reject(new Error('使用统计已中断，请重试'));
    this.pending.clear();
    await worker?.terminate();
  }
}

// When running TypeScript sources directly (dev server or Vitest), no
// compiled worker entry point is required. Both paths use the same reader.
export function createUsageService(root: string): UsageReader {
  return new URL(import.meta.url).pathname.endsWith('.ts') ? new HostUsageIndex(root) : new UsageService(root);
}
