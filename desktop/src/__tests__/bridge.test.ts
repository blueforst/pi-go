import { describe, expect, it, vi } from 'vitest';
import { createDesktopBridge } from '../bridge.js';

describe('@pi-go/desktop bridge', () => {
  it('forwards local host lifecycle and directory picker commands to Tauri IPC', async () => {
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'pick_local_directory') return '/Users/dev/workspace/pi-go';
      if (cmd === 'start_local_host') return { running: true, managedByDesktop: true, pid: 4242, directUrl: 'http://127.0.0.1:7680' };
      if (cmd === 'local_host_status') return { running: true, managedByDesktop: true, pid: 4242 };
      if (cmd === 'stop_local_host') return { running: false, managedByDesktop: false };
      return null;
    });

    const bridge = createDesktopBridge(invoke as never, 'MacBook Pro');
    expect(bridge.kind).toBe('desktop-tauri');
    expect(bridge.deviceName).toBe('MacBook Pro');
    expect(await bridge.pickLocalDirectory()).toBe('/Users/dev/workspace/pi-go');

    const started = await bridge.startLocalHost('https://pi.example.com');
    expect(started.running).toBe(true);
    expect(invoke).toHaveBeenCalledWith('start_local_host', { relayUrl: 'https://pi.example.com' });

    const stopped = await bridge.stopLocalHost();
    expect(stopped.running).toBe(false);
  });
});
