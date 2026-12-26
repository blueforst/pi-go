import { bytesToBase64Url, operationFingerprint, randomBytes, type OperationStatus } from '@pi-go/protocol';

// Losing a response does not prove that the Host rejected a write.
export class DeliveryUnknownError extends Error {}
const STORAGE = 'pigo_unconfirmed_v1';

interface PendingWrite {
  key: string;
  id: string;
  expires: number;
}

/** Keep only fingerprints in this tab. Never queue prompts for automatic delivery. */
export class SessionDelivery {
  private pending: PendingWrite[] = [];

  constructor() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(STORAGE) ?? '[]');
      if (Array.isArray(saved)) this.pending = saved.filter(p => p && typeof p.id === 'string' && p.expires > Date.now()).slice(-32);
    } catch {
      // Native shells and private browsing may not have session storage.
    }
  }

  private save() {
    try {
      sessionStorage.setItem(STORAGE, JSON.stringify(this.pending));
    } catch {
      // Keep the in-memory copy.
    }
  }

  private forget(entry: PendingWrite) {
    this.pending = this.pending.filter(p => p !== entry);
    this.save();
  }

  async send<T>(
    scope: unknown,
    sendOnce: (id: string) => Promise<T>,
    lookup: (id: string) => Promise<OperationStatus>
  ): Promise<T> {
    const key = operationFingerprint(scope);
    this.pending = this.pending.filter(p => p.expires > Date.now());
    const previous = this.pending.find(p => p.key === key);
    const entry = previous ?? { key, id: bytesToBase64Url(randomBytes(16)), expires: Date.now() + 10 * 60_000 };
    if (!previous) {
      this.pending = [...this.pending.slice(-31), entry];
      this.save();
      try {
        const result = await sendOnce(entry.id);
        this.forget(entry);
        return result;
      } catch (err) {
        if (!(err instanceof DeliveryUnknownError)) {
          this.forget(entry);
          throw err;
        }
      }
    }

    // Only a read is safe here. The original task might already be running.
    const status = await lookup(entry.id).catch(() => null);
    if (status?.state === 'accepted') {
      this.forget(entry);
      return {
        sessionId: status.sessionId, recovered: true, retried: Boolean(previous),
        ...(status.disposition === 'handled' ? { disposition: 'handled' } : {})
      } as T;
    }
    if (status?.state === 'failed') {
      this.forget(entry);
      throw new Error(status.error);
    }
    if (previous && status?.state === 'unknown') {
      this.forget(entry);
      throw new DeliveryUnknownError('宿主机没有保留执行记录，请核实历史后再决定是否重新发送');
    }
    throw new DeliveryUnknownError('尚未确认执行结果，请先检查会话记录。再次发送相同内容会先查询状态');
  }
}
