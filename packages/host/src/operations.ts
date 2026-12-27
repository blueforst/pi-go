import { operationFingerprint, type ClientRpcRequest, type OperationStatus } from '@pi-go/protocol';

type Write = Extract<ClientRpcRequest, { method: 'sessions.create' | 'sessions.prompt' }>;
interface Receipt {
  fingerprint: string;
  status: OperationStatus;
  expires: number;
  pending?: Promise<unknown>;
}

// Device-scoped, in-memory receipts. Do not retain completed Pi response bodies.
export class OperationLog {
  private readonly entries = new Map<string, Receipt>();

  private lookup(key: string) {
    const entry = this.entries.get(key);
    if (entry && entry.expires <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  status(device: string, id: string): OperationStatus {
    return this.lookup(JSON.stringify([device, id]))?.status ?? { state: 'unknown' };
  }

  async execute(device: string, req: Write, run: () => Promise<unknown>): Promise<unknown> {
    if (!req.operationId) return run(); // older clients
    if (typeof req.operationId !== 'string' || req.operationId.length > 128) throw new Error('Invalid operation ID');
    const key = JSON.stringify([device, req.operationId]);
    const fingerprint = operationFingerprint([req.method, req.params]);
    const existing = this.lookup(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error('OPERATION_CONFLICT');
      if (existing.pending) return existing.pending;
      if (existing.status.state === 'failed') throw new Error(existing.status.error);
      return existing.status;
    }
    if (this.entries.size >= 2048) {
      for (const [id, record] of this.entries) {
        if (!record.pending) {
          this.entries.delete(id);
          break;
        }
      }
      if (this.entries.size >= 2048) throw new Error('OPERATION_LIMIT');
    }
    const receipt: Receipt = { fingerprint, status: { state: 'pending' }, expires: Infinity };
    this.entries.set(key, receipt);
    try {
      // Reserve the session before a stop or rewind arriving in the same
      // socket read can overtake this prompt. Keep the receipt on failure.
      receipt.pending = run();
      const result = await receipt.pending;
      const sessionId = req.method === 'sessions.create'
        ? (result as { sessionId: string }).sessionId
        : req.params.sessionId;
      // Extensions can consume input without starting a run or emitting a
      // terminal event. Retain that fact without retaining response content.
      const reply = req.method === 'sessions.create' ? (result as { result?: unknown }).result : result;
      const handled = (reply as { disposition?: string } | undefined)?.disposition === 'handled';
      receipt.status = { state: 'accepted', sessionId, ...(handled ? { disposition: 'handled' } : {}) };
      return result;
    } catch (err) {
      receipt.status = { state: 'failed', error: String(err instanceof Error ? err.message : err).slice(0, 512) };
      throw err;
    } finally {
      receipt.pending = undefined;
      receipt.expires = Date.now() + 15 * 60_000;
    }
  }
}
