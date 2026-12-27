import { relayAddress } from '@pi-go/protocol';

// Direct routes are explicit and limited to a local Host. A Relay may also run on localhost.
export function localHostPort(address: string): number | null {
  const port = /^ws:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/ws\/direct$/.exec(address)?.[1];
  return port && Number(port) <= 65535 ? Number(port) : null;
}

export function isLocalHostRoute(address: string): boolean {
  return localHostPort(address) !== null;
}

export { relayAddress };

export function relaySocketAddress(value: string): string {
  const base = relayAddress(value);
  if (!base) throw new Error('请输入有效的 Relay 地址，例如 https://pi.example.com');
  return base.replace(/^http/, 'ws') + '/ws/client';
}

export function clientSocketAddress(value: string): string {
  return isLocalHostRoute(value) ? value : relaySocketAddress(value);
}
