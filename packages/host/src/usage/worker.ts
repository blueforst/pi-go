import { parentPort, workerData } from 'node:worker_threads';
import { HostUsageIndex } from './index.js';
import type { UsageReply, UsageRequest } from './service.js';

const index = new HostUsageIndex(workerData);
const port = parentPort!;
port.on('message', async ({ id, range, refresh, invalidated }: UsageRequest) => {
  if (invalidated) index.invalidate();
  try {
    const data = await index.report(range, refresh);
    port.postMessage({ id, data } satisfies UsageReply);
  } catch (error) {
    port.postMessage({ id, error: error instanceof Error ? error.message : String(error) } satisfies UsageReply);
  }
});
