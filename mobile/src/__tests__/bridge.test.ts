import { describe, expect, it } from 'vitest';
import { createMobileBridge, parsePairingUri } from '../bridge.js';

describe('@pi-go/mobile bridge', () => {
  it('parses pigo:// deep links, https hash links, and raw 8-char codes', () => {
    expect(parsePairingUri('pigo://pair?relay=https%3A%2F%2Fpi.example.com&code=7k4m-9p2q')).toEqual({
      relayUrl: 'https://pi.example.com',
      code: '7K4M-9P2Q',
      directUrl: undefined,
      hostId: undefined,
      hostPubKey: undefined
    });

    expect(parsePairingUri('https://pi.example.com/#pair=abcd-efgh')).toEqual({
      relayUrl: 'https://pi.example.com',
      code: 'ABCD-EFGH'
    });

    expect(parsePairingUri('7K4M9P2Q')).toEqual({
      code: '7K4M9P2Q'
    });

    expect(parsePairingUri('not a link')).toBeNull();
  });

  it('creates a Capacitor PlatformBridge descriptor', () => {
    const bridge = createMobileBridge({ deviceName: 'iPhone 16 Pro' });
    expect(bridge.kind).toBe('mobile-capacitor');
    expect(bridge.deviceName).toBe('iPhone 16 Pro');
  });
});
