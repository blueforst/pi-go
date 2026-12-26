import net from 'node:net';
import { expect, vi } from 'vitest';

// A helper with inherited stdout/stderr can outlive its parent. A private
// listener tells us whether it actually exited, even before orphan reaping.
export const listenerScript = `
  const server = require('node:net').createServer(socket => socket.end());
  server.listen(0, '127.0.0.1', () => {
    require('node:fs').writeFileSync(process.argv.at(-1), String(server.address().port));
  });
  setTimeout(() => server.close(), 12000);
`;

export async function expectListenerClosed(port: number) {
  expect(port).toBeGreaterThan(0);
  await vi.waitFor(async () => {
    const alive = await new Promise<boolean>(resolve => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    expect(alive).toBe(false);
  }, { timeout: 1500 });
}
