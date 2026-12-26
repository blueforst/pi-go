import { MAX_PAIR_TTL_SEC, MIN_PAIR_TTL_SEC } from '@pi-go/protocol';

export interface PairCodeEntry {
  hostId: string;
  codeHash: string;
  expiresAt: number;
  failedAttempts: number;
}

/**
 * In-memory rate limiter (5 attempts/min per IP) and short-code registry
 * with TTL expiration + 3-consecutive-failure circuit breaker.
 */
export class ShortCodeGuard {
  private readonly codes = new Map<string, PairCodeEntry>();
  private readonly hostToCode = new Map<string, string>();
  private readonly ipAttempts = new Map<string, number[]>();
  private readonly maxPerMin: number;
  private readonly maxCodeFails: number;
  private readonly nowFn: () => number;

  constructor(opts?: { maxPerMin?: number; maxCodeFails?: number; now?: () => number }) {
    this.maxPerMin = opts?.maxPerMin ?? 5;
    this.maxCodeFails = opts?.maxCodeFails ?? 3;
    this.nowFn = opts?.now ?? (() => Date.now());
  }

  register(hostId: string, codeHash: string, ttlSec = 60): void {
    this.clearHost(hostId);
    const clampedTtl = Math.max(MIN_PAIR_TTL_SEC, Math.min(MAX_PAIR_TTL_SEC, Number.isFinite(ttlSec) ? ttlSec : 60));
    const entry: PairCodeEntry = {
      hostId,
      codeHash,
      expiresAt: this.nowFn() + clampedTtl * 1000,
      failedAttempts: 0
    };
    this.codes.set(codeHash, entry);
    this.hostToCode.set(hostId, codeHash);
  }

  clearHost(hostId: string): void {
    const prev = this.hostToCode.get(hostId);
    if (prev) {
      this.codes.delete(prev);
      this.hostToCode.delete(hostId);
    }
  }

  checkRateLimit(ip: string): boolean {
    const now = this.nowFn();
    const windowStart = now - 60_000;
    const list = (this.ipAttempts.get(ip) ?? []).filter((t) => t > windowStart);
    if (list.length >= this.maxPerMin) {
      this.ipAttempts.set(ip, list);
      return false;
    }
    list.push(now);
    this.ipAttempts.set(ip, list);
    return true;
  }

  lookup(codeHash: string, ip: string): { ok: true; hostId: string } | { ok: false; code: string; message: string } {
    if (!this.checkRateLimit(ip)) {
      return { ok: false, code: 'RATE_LIMITED', message: '尝试过于频繁，请 1 分钟后再试' };
    }
    const now = this.nowFn();
    this.pruneExpired(now);

    const entry = this.codes.get(codeHash);
    if (!entry) {
      // Increment failure counters on all active short codes to trip breaker against brute force
      for (const active of [...this.codes.values()]) {
        active.failedAttempts += 1;
        if (active.failedAttempts >= this.maxCodeFails) {
          this.clearHost(active.hostId);
        }
      }
      return { ok: false, code: 'INVALID_OR_EXPIRED', message: '配对码无效或已过期' };
    }

    if (now >= entry.expiresAt) {
      this.clearHost(entry.hostId);
      return { ok: false, code: 'INVALID_OR_EXPIRED', message: '配对码已过期' };
    }

    return { ok: true, hostId: entry.hostId };
  }

  private pruneExpired(now: number): void {
    for (const [hash, entry] of this.codes) {
      if (now >= entry.expiresAt) {
        this.codes.delete(hash);
        if (this.hostToCode.get(entry.hostId) === hash) {
          this.hostToCode.delete(entry.hostId);
        }
      }
    }
  }
}
