import {
  formatShortCode, MAX_PAIR_TTL_SEC, MIN_PAIR_TTL_SEC, type IdentityKeyPair, type PairingLinkPayload
} from '@pi-go/protocol';
import type { PiGoHostDaemon } from './daemon.js';

type PairWindow = ReturnType<PiGoHostDaemon['startPairWindow']>;

export function pairingTtl(value: string | undefined) {
  if (value === undefined) return undefined;
  const ttl = Number(value);
  if (!Number.isInteger(ttl) || ttl < MIN_PAIR_TTL_SEC || ttl > MAX_PAIR_TTL_SEC) {
    throw new Error(`--ttl 必须是 ${MIN_PAIR_TTL_SEC} 到 ${MAX_PAIR_TTL_SEC} 之间的整数秒数`);
  }
  return ttl;
}

export function printPairWindow(win: PairWindow) {
  console.log(`[pi-go] One-Time Pairing Code (${Math.round((win.expiresAt - Date.now()) / 1000)}s) : ${win.code}`);
  console.log(`[pi-go] One-Click Pair Link        : ${win.pairLink}`);
  console.log('[pi-go] Valid code auto-approves immediately and is consumed after single use.');
}

function matchingWindow(value: unknown, identity: IdentityKeyPair): value is PairWindow {
  try {
    const win = value as PairWindow;
    if (!Number.isSafeInteger(win.expiresAt) || win.expiresAt <= Date.now() ||
        typeof win.code !== 'string' || formatShortCode(win.code) !== win.code ||
        typeof win.pairLink !== 'string' || /[\x00-\x1f\x7f]/.test(win.pairLink)) return false;
    const url = new URL(win.pairLink);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hash.startsWith('#pair=')) return false;
    const link: PairingLinkPayload = JSON.parse(Buffer.from(url.hash.slice(6), 'base64url').toString('utf8'));
    return link.v === 1 && link.code === win.code && link.hostId === identity.id && link.hostSignPub === identity.publicKey;
  } catch {
    return false;
  }
}

/** Only a refused connection means we should start a standalone Host.
 * An occupied, slow or unhealthy port must not trigger another daemon. */
export async function pairWithRunningHost(
  port: number, identity: IdentityKeyPair | undefined, ttlSec = 180, timeoutMs = 5000
): Promise<PairWindow | undefined> {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Host 监听端口无效');
  if (!port) return;
  const base = 'http://127.0.0.1:' + port;
  const signal = AbortSignal.timeout(timeoutMs);
  const options = { signal, redirect: 'error' as const };
  let health: Response;
  try {
    health = await fetch(base + '/healthz', options);
  } catch (error) {
    const cause = (error as Error).cause as NodeJS.ErrnoException | undefined;
    if (cause?.code === 'ECONNREFUSED') return;
    throw new Error(`无法连接本机 Host，请检查端口 ${port} 和运行状态`);
  }
  if (health.status === 503) throw new Error('Host registry unavailable. Check the running daemon logs before pairing.');
  const status = await health.json().catch(() => null) as { ok?: boolean; hostId?: string } | null;
  if (!health.ok || status?.ok !== true || !identity || status.hostId !== identity.id) {
    throw new Error(`HOST_ID_MISMATCH: 端口 ${port} 上的服务与当前 Host 不符，请检查 PIGO_CONFIG_DIR 和监听端口`);
  }
  const result = await fetch(base + '/__local/pair/start', {
    ...options, method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ttlSec, hostId: identity.id })
  }).catch(() => undefined);
  const win = result?.ok ? await result.json().catch(() => null) : undefined;
  if (!matchingWindow(win, identity)) throw new Error('未取得有效的本机配对码，请检查 Host 状态并重试');
  return win;
}
