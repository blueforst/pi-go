import type { AppState } from './types';

// Controls tied to one connection must become usable again on disconnect,
// even if the old RPC promise settles after the next connection starts.
export function idleHostRequests() {
  return {
    providerSaving: false,
    hostFleetSyncSaving: false,
    revokingDevice: null,
    piSettingsLoading: false,
    piSettingsSaving: false,
    diskUsageLoading: false,
    hostPiLoading: false,
    hostPiUpdating: false
  } satisfies Partial<AppState>;
}

// Reset only Host-specific data. Keep client preferences and local desktop status.
export function initialHostState() {
  return {
    ...idleHostRequests(),
    hostCommands: [],
    sessionReferencesSupported: false,
    fileUploadsSupported: false,
    attachmentRecall: false,
    providers: [],
    providerWarnings: [],
    enabledModelKeys: [],
    activeModelKey: '',
    activeThinking: 'high',
    defaultModelKey: '',
    titleSummaryModel: '',
    trustedDevices: [],
    hostFleetDeviceSync: true,
    relayFleetSyncEnabled: true,
    magicContextConfig: null,
    piSettings: null,
    diskUsage: null,
    hostUpdate: null,
    hostPiInfo: null,
    hostPiOutput: ''
  } satisfies Partial<AppState>;
}
