import type WebSocket from 'ws';
import { type completeClientHandshake, type HostRpcMessage, unwrapRelayBinary } from '@pi-go/protocol';

export function nextRpcResponse(
  ws: WebSocket, channel: ReturnType<typeof completeClientHandshake>, id: string, timeoutMs = 4000
): Promise<HostRpcMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for RPC ' + id));
    }, timeoutMs);
    const onMsg = (raw: WebSocket.RawData, isBinary: boolean) => {
      if (!isBinary) return;
      // A devices_updated push may arrive between the handshake and the
      // reply. Process each frame in order and match the requested RPC.
      try {
        const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer);
        const msg = channel.decryptJson<HostRpcMessage>(unwrapRelayBinary(bytes).e2eeFrame);
        if (msg?.type !== 'rpc_response' || msg.id !== id) return;
        cleanup();
        resolve(msg);
      } catch (err) {
        cleanup();
        reject(err);
      }
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMsg);
      ws.off('error', onErr);
    };
    ws.on('message', onMsg);
    ws.on('error', onErr);
  });
}
