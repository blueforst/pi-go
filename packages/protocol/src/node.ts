// Node-only lifecycle helpers. Keep this entry point out of the browser bundle.
import type { Server } from 'node:http';
import type { WebSocket } from 'ws';

/** An OPEN TCP socket can outlive the desktop process, a NAT mapping or a sleeping laptop. */
export function monitorSocket(ws: WebSocket, intervalMs = 15_000, registered?: () => boolean): void {
  ws.on('error', () => ws.terminate());
  let waiting = false;
  const check = () => {
    if (ws.readyState !== ws.OPEN) return;
    if (waiting || (registered && !registered())) return ws.terminate();
    waiting = true;
    ws.ping();
  };
  const start = () => {
    const timer = setInterval(check, intervalMs);
    timer.unref();
    ws.on('pong', () => { waiting = false; });
    ws.once('close', () => clearInterval(timer));
  };
  // An outbound Host may spend most of a heartbeat interval opening the TCP connection.
  if (ws.readyState === ws.CONNECTING) ws.once('open', start);
  else if (ws.readyState === ws.OPEN) start();
}

/**
 * server.closeAllConnections() skips upgraded sockets. Include every socket
 * tracked by ws, even if we haven't received a hello or registration yet.
 */
export async function closeSocketServer(server: Server, sockets: Iterable<WebSocket>): Promise<void> {
  const closed = new Promise<void>(resolve => server.close(() => resolve()));
  const pending = new Set(sockets);
  const forceClose = setTimeout(() => {
    for (const ws of pending) ws.terminate();
    server.closeAllConnections();
  }, 1000);
  forceClose.unref();
  try {
    const closing = [...pending].map(ws => new Promise<void>(resolve => {
      if (ws.readyState === ws.CLOSED) return resolve();
      ws.once('close', () => {
        pending.delete(ws);
        resolve();
      });
      ws.close(1001, 'Server shutting down');
    }));
    await Promise.all([closed, ...closing]);
  } finally {
    clearTimeout(forceClose);
  }
}
