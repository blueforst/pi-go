import { MAX_PAIR_TTL_SEC, MIN_PAIR_TTL_SEC } from '@pi-go/protocol';

const RATE_WINDOW_MS = 60_000;

export interface PairCodeEntry {
  hostId: string;
  codeHash: string;
  expiresAt: number;
  failedAttempts: number;
  linkVersion?: 2;
}

/**
 * In-memory rate limiter (5 attempts/min per IP) and pairing registry
 * with TTL expiration. Keep the legacy circuit breaker for short codes.
 */
export class ShortCodeGuard {
  private readonly codes = new Map<string, PairCodeEntry>();
  private readonly hostToCode = new Map<string, string>();
  private readonly ipAttempts = new Map<string, number[]>();
  private lastSweepAt?: number;
  private readonly maxPerMin: number;
  private readonly maxCodeFails: number;
  private readonly nowFn: () => number;

  constructor(opts?: { maxPerMin?: number; maxCodeFails?: number; now?: () => number }) {
    this.maxPerMin = opts?.maxPerMin ?? 5;
    this.maxCodeFails = opts?.maxCodeFails ?? 3;
    this.nowFn = opts?.now ?? (() => Date.now());
  }

  register(hostId: string, codeHash: string, ttlSec = 60, linkVersion?: 2): void {
    this.clearHost(hostId);
    const clampedTtl = Math.max(MIN_PAIR_TTL_SEC, Math.min(MAX_PAIR_TTL_SEC, Number.isFinite(ttlSec) ? ttlSec : 60));
    const entry: PairCodeEntry = {
      hostId,
      codeHash,
      expiresAt: this.nowFn() + clampedTtl * 1000,
      linkVersion,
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
    // Keep the limiter bounded even on a Relay with update polling disabled.
    if (this.lastSweepAt === undefined || now < this.lastSweepAt || now - this.lastSweepAt >= RATE_WINDOW_MS) {
      this.pruneExpired(now);
    }
    const windowStart = now - RATE_WINDOW_MS;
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
    const entry = this.codes.get(codeHash);
    const now = this.nowFn();
    if (!entry || now >= entry.expiresAt) {
      // A mistyped or expired link has no identifiable owner. Do not let
      // unrelated failures invalidate 192-bit links issued by other Hosts.
      for (const active of this.codes.values()) {
        if (now >= active.expiresAt) {
          this.clearHost(active.hostId);
          continue;
        }
        if (active.linkVersion === 2) continue;
        active.failedAttempts += 1;
        if (active.failedAttempts >= this.maxCodeFails) {
          this.clearHost(active.hostId);
        }
      }
      return { ok: false, code: 'INVALID_OR_EXPIRED', message: '配对链接无效或已过期' };
    }

    return { ok: true, hostId: entry.hostId };
  }

  /** Also run from the Relay poll so a quiet server can release its last burst. */
  pruneExpired(now = this.nowFn()): void {
    this.lastSweepAt = now;
    const cutoff = now - RATE_WINDOW_MS;
    for (const [ip, times] of this.ipAttempts) {
      if (times.every(t => t <= cutoff)) this.ipAttempts.delete(ip);
    }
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
