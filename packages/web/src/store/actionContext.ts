import type { StoreApi } from 'zustand';
import type { PiGoTransport } from '../lib/transport';
import type { AppState } from './types';

/** Dependencies shared by Host actions. The guard captures one connection,
 * including its generation, so reconnecting the same Host invalidates old work. */
export interface HostActionContext {
  get: StoreApi<AppState>['getState'];
  set: StoreApi<AppState>['setState'];
  transport: Pick<PiGoTransport, 'rpc' | 'isConnected'>;
  captureConnection: () => () => boolean;
}

export type HostRequest = Parameters<PiGoTransport['rpc']>[0];
