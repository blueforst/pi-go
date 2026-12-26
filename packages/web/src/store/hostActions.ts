import type { HostActionContext } from './actionContext';
import { createModelActions } from './modelActions';
import { createProviderActions } from './providerActions';
import { createSettingsActions } from './settingsActions';
import { createWorkspaceActions } from './workspaceActions';
import type { AppState } from './types';

// Reset only Host-specific data. Keep client preferences and local desktop status.
export function initialHostState() {
  return {
    hostCommands: [],
    providers: [],
    providerWarnings: [],
    providerSaving: false,
    enabledModelKeys: [],
    activeModelKey: '',
    activeThinking: 'high',
    defaultModelKey: '',
    titleSummaryModel: '',
    trustedDevices: [],
    hostFleetDeviceSync: true,
    relayFleetSyncEnabled: true,
    hostFleetSyncSaving: false,
    revokingDevice: null,
    magicContextConfig: null,
    piSettings: null,
    piSettingsLoading: false,
    piSettingsSaving: false,
    diskUsage: null,
    diskUsageLoading: false,
    hostUpdate: null,
    hostPiInfo: null,
    hostPiLoading: false,
    hostPiUpdating: false,
    hostPiOutput: ''
  } satisfies Partial<AppState>;
}

export function createHostActions(context: HostActionContext) {
  return {
    ...createModelActions(context),
    ...createProviderActions(context),
    ...createSettingsActions(context),
    ...createWorkspaceActions(context)
  };
}
