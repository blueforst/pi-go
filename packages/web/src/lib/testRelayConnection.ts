import { generateIdentityKeyPair, type RelayServerToClientMessage } from '@pi-go/protocol';
import { relaySocketAddress } from './connectionAddress';
import { answerPresenceChallenge, startPresence } from './relayPresence';

const CONNECT_FAILED = '无法连接 Relay，请检查地址、证书和 WebSocket 代理配置';
const INVALID_REPLY = '服务未返回有效的 Pi-Go Relay 响应，请检查地址和代理路径';

/** Check the actual client route, without pairing, discovering Hosts or using the saved device identity. */
export async function testRelayConnection(address: string, signal: AbortSignal): Promise<number> {
  if (signal.aborted) throw signal.reason;
  const url = relaySocketAddress(address);
  const identity = generateIdentityKeyPair();
  const started = performance.now();
  let ws: WebSocket;
  try {
    ws = new WebSocket(url);
  } catch {
    throw new Error(CONNECT_FAILED);
  }

  return new Promise<number>((resolve, reject) => {
    let challenged = false;
    const timer = setTimeout(() => finish(new Error('连接超时，请检查网络和 Relay 地址')), 8_000);
    const abort = () => finish(new DOMException('已取消测试', 'AbortError'));
    function finish(error?: Error) {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      ws.close();
      if (error) reject(error);
      else resolve(Math.round(performance.now() - started));
    }

    signal.addEventListener('abort', abort, { once: true });
    ws.onerror = ws.onclose = () => finish(new Error(CONNECT_FAILED));
    ws.onopen = () => {
      try {
        startPresence(ws, identity, [], false);
      } catch {
        finish(new Error(CONNECT_FAILED));
      }
    };
    ws.onmessage = ({ data }) => {
      // A WebSocket upgrade alone can also succeed against a different service.
      if (typeof data !== 'string' || data.length > 4096) return finish(new Error(INVALID_REPLY));
      try {
        const msg = JSON.parse(data) as RelayServerToClientMessage;
        if (msg.type === 'update_available') return;
        if (!challenged && msg.type === 'presence_challenge' &&
            typeof msg.nonce === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(msg.nonce)) {
          challenged = true;
          answerPresenceChallenge(ws, identity, msg.nonce);
          return;
        }
        if (challenged && msg.type === 'presence_snapshot' &&
            Array.isArray(msg.onlineHostIds) && !msg.onlineHostIds.length) return finish();
        if (msg.type === 'relay_error') return finish(new Error('Relay 拒绝了连接测试，请检查服务配置'));
      } catch {
        // Do not surface arbitrary text from an unverified server.
      }
      finish(new Error(INVALID_REPLY));
    };
  });
}
