import type { IdentityKeyPair } from '@pi-go/protocol';

export const DEFAULT_LOCAL_HOST_PORT = 7788;

export interface LocalHostStatus {
  running: boolean;
  managedByDesktop: boolean;
  pid?: number;
  directUrl?: string;
}

export type TauriInvoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export interface DesktopNativeBridge {
  readonly kind: 'desktop-tauri';
  readonly deviceName: string;
  getOrCreateIdentity?: () => Promise<IdentityKeyPair>;
  pickLocalDirectory: () => Promise<string | null>;
  startLocalHost: (relayUrl?: string, port?: number) => Promise<LocalHostStatus>;
  stopLocalHost: () => Promise<LocalHostStatus>;
  localHostStatus: () => Promise<LocalHostStatus>;
}

/**
 * Installs Tauri v2 native capabilities onto window.__PIGO_NATIVE_BRIDGE__
 * so the shared @pi-go/web frontend can seamlessly pick local folders and
 * optionally manage a local pi-go-host daemon (while remaining 100% decoupled
 * when connecting to remote headless Linux hosts).
 */
export function createDesktopBridge(invoke: TauriInvoke, deviceName = 'Pi-Go Desktop'): DesktopNativeBridge {
  return {
    kind: 'desktop-tauri',
    deviceName,
    async pickLocalDirectory(): Promise<string | null> {
      return invoke<string | null>('pick_local_directory');
    },
    async startLocalHost(relayUrl?: string, port?: number): Promise<LocalHostStatus> {
      return invoke<LocalHostStatus>('start_local_host', {
        relayUrl: relayUrl ?? null,
        ...(typeof port === 'number' ? { port } : {})
      });
    },
    async stopLocalHost(): Promise<LocalHostStatus> {
      return invoke<LocalHostStatus>('stop_local_host');
    },
    async localHostStatus(): Promise<LocalHostStatus> {
      return invoke<LocalHostStatus>('local_host_status');
    }
  };
}

export function installDesktopBridge(invoke: TauriInvoke, deviceName?: string): DesktopNativeBridge {
  const bridge = createDesktopBridge(invoke, deviceName);
  if (typeof window !== 'undefined') {
    (window as unknown as { __PIGO_NATIVE_BRIDGE__?: DesktopNativeBridge }).__PIGO_NATIVE_BRIDGE__ = bridge;
  }
  return bridge;
}
