import { describe, expect, it, vi } from 'vitest';
import { createDesktopBridge, DEFAULT_LOCAL_HOST_PORT } from '../bridge.js';

describe('@pi-go/desktop bridge', () => {
  it('forwards local host lifecycle, custom port, and directory picker commands to Tauri IPC with default port 7788', async () => {
    expect(DEFAULT_LOCAL_HOST_PORT).toBe(7788);
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'pick_local_directory') return '/Users/dev/workspace/pi-go';
      if (cmd === 'start_local_host') {
        const port = typeof args?.port === 'number' ? args.port : DEFAULT_LOCAL_HOST_PORT;
        return { running: true, managedByDesktop: true, pid: 4242, directUrl: `http://127.0.0.1:${port}` };
      }
      if (cmd === 'local_host_status') return { running: true, managedByDesktop: true, pid: 4242, directUrl: 'http://127.0.0.1:7788' };
      if (cmd === 'stop_local_host') return { running: false, managedByDesktop: false };
      return null;
    });

    const bridge = createDesktopBridge(invoke as never, 'MacBook Pro');
    expect(bridge.kind).toBe('desktop-tauri');
    expect(bridge.deviceName).toBe('MacBook Pro');
    expect(await bridge.pickLocalDirectory()).toBe('/Users/dev/workspace/pi-go');

    const started = await bridge.startLocalHost('https://pi.example.com');
    expect(started.running).toBe(true);
    expect(started.directUrl).toBe('http://127.0.0.1:7788');
    expect(invoke).toHaveBeenCalledWith('start_local_host', { relayUrl: 'https://pi.example.com' });

    const custom = await bridge.startLocalHost('https://pi.example.com', 7899);
    expect(custom.directUrl).toBe('http://127.0.0.1:7899');
    expect(invoke).toHaveBeenCalledWith('start_local_host', { relayUrl: 'https://pi.example.com', port: 7899 });

    const stopped = await bridge.stopLocalHost();
    expect(stopped.running).toBe(false);
  });
});
