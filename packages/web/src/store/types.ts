import type { PreparedAttachments } from './attachmentDrafts';
import type {
  HostDirectoryListing,
  HostDiskUsageResult,
  HostRpcMessage,
  HostUpdateStatus,
  LocalPiInstallOptions,
  MagicContextConfigResult,
  MagicContextConfigUpdateParams,
  PairingTarget,
  PiModelEntry,
  PiProviderEntry,
  PiRuntimeInfo,
  PiRuntimeProfile,
  PiSettingsApplyResult,
  PiSettingsState,
  PiUpdateResult,
  ProviderHeaderEntry,
  ProviderTestResult,
  SlashCommandInfo,
  TrustedDeviceSummary,
  UpdateTarget,
  WorkspaceListOptions
} from '@pi-go/protocol';
import type { LeftPref } from '../lib/layout';
import type { DesktopEnvStatus, DesktopInstallResult } from '../lib/platform';
import type { ClientUpdateStatus } from '../lib/updater';

export interface TurnUsage {
  /** Number of assistant messages with usage and size of the last prompt (including cache). */
  requests?: number;
  latestInput?: number;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  cost?: number;
}

export interface ChatStep {
  kind: 'read' | 'edit' | 'run' | 'think';
  toolName?: string;
  toolCallId?: string;
  resultApplied?: boolean;
  text: string;
  diff?: string;
  /** File touched by a file-mutating tool (write/edit), used to derive changed files. */
  filePath?: string;
  detail?: string;
  running?: boolean;
  isError?: boolean;
  startedAt?: number;
  durationMs?: number;
}

export interface ChangedFileItem {
  name: string;
  dir: string;
  path: string;
  add: string;
  del: string;
  created?: boolean;
}

export interface ChatTurn {
  id: string;
  userEntryId?: string;
  userText: string;
  thinking?: string;
  thinkingDuration?: string;
  // Offsets into this turn before the current assistant message began.
  streamingStart?: { reply: number; thinking: number };
  pendingModelError?: string;
  steps: ChatStep[];
  reply: string;
  stats: string;
  usage?: TurnUsage;
  startedAt?: number;
  firstTokenAt?: number;
  durationMs?: number;
  tps?: number;
  changedFiles: ChangedFileItem[];
  entryStart?: number;
  entryEnd?: number;
}

export interface ChatItem {
  id: string;
  wsId: string;
  group: string;
  title: string;
  status: 'idle' | 'running';
  unread: boolean;
  model: string;
  modelKey?: string;
  thinkingLevel?: string;
  loaded?: boolean;
  historyAccess?: number;
  historyRequest?: HistoryRequest;
  historyError?: string;
  createFailed?: boolean;
  awaitingRemoteTurn?: boolean;
  pinned?: boolean;
  archived?: boolean;
  updatedAt?: string;
  sizeBytes?: number;
  compactionCount?: number;
  hasOlderTurns?: boolean;
  oldestEntryIndex?: number;
  loadingOlderTurns?: boolean;
  hasNewerTurns?: boolean;
  newestEntryIndex?: number;
  nextHistoryTurn?: number;
  loadingNewerTurns?: boolean;
  totalTurns?: number;
  lastEventSeq?: number;
  lastEventStreamId?: string;
  seenStreamIds?: string[];
  turns: ChatTurn[];
  queuedMsg: string | null;
}

export type SessionEventMessage = Extract<HostRpcMessage, { type: 'session_event' }>;
export type ExtensionUiRequestItem = {
  sending?: boolean;
  sessionId: string;
  requestId: string;
  kind: 'select' | 'confirm' | 'input' | 'editor';
  payload: Record<string, unknown>;
};

export interface HistoryRequest {
  kind: 'open' | 'older' | 'newer' | 'latest' | 'resume';
  generation: number;
}

export interface WorkspaceItem {
  id: string;
  name: string;
  path: string;
  branch: string;
  files: Array<{ name: string; path: string; diff: string; preview: string }>;
}

export interface HostItem {
  id: string;
  name: string;
  hostSignPub?: string;
  relayUrl?: string;
  status: 'online' | 'offline' | 'connecting';
  shortStatus: string;
  detail: string;
  workspaces: WorkspaceItem[];
  chats: ChatItem[];
}

export interface SavedPairedHost {
  hostId: string;
  hostName: string;
  hostSignPub: string;
  relayUrl: string;
}

export type SettingsPage =
  | 'hub'
  | 'models'
  | 'title-summary'
  | 'pi-settings'
  | 'provider-detail'
  | 'model-detail'
  | 'workspaces'
  | 'appearance'
  | 'usage'
  | 'data'
  | 'local-env'
  | 'hosts'
  | 'relay'
  | 'devices'
  | 'plugins'
  | 'plugin-magic-context'
  | 'about';

export interface AppState {
  // Appearance
  themePref: 'light' | 'dark' | 'system';
  accentSource: 'preset' | 'custom';
  preset: string;
  customHue: number;
  motionLevel: 'standard' | 'lively' | 'reduced';
  chatFontSize: 'compact' | 'normal' | 'large';
  foldCompletedSteps: boolean;

  // Adaptive 3-pane layout
  leftPref: LeftPref;
  leftOpenOverlay: boolean;
  rightOpen: boolean;
  rightExpanded: boolean;
  rightView: 'overview' | 'detail';
  detailTab: string;
  overviewWidgetIds: string[];
  dismissedOverviewWidgetIds: string[];
  leftWidth: number;
  rightWidth: number;
  resizingSide: null | 'left' | 'right';
  willCollapse: boolean;

  // Settings
  settingsOpen: boolean;
  settingsPage: SettingsPage;
  selectedProviderId: string | null;
  selectedModelId: string | null;

  // Live Hosts & Conversations (zero demo data)
  hosts: HostItem[];
  connectedHostId: string | null;
  usageRevision: number;
  fileUploadsSupported: boolean;
  attachmentRecall: boolean;
  activeHostId: string;
  activeChatId: string | null;
  historyReader: { hostId: string; chatId: string } | null;
  blankWsId: string;
  sidebarWorkspaceId: string | null;
  sidebarFilter: 'all' | 'running' | 'unread';
  sidebarSearch: string;
  groupByWorkspace: boolean;
  steerMode: 'steer' | 'queue';
  hostCommands: SlashCommandInfo[];

  // Providers & Models (synced from Pi native config on Host)
  providers: PiProviderEntry[];
  providerWarnings: string[];
  providerSaving: boolean;
  enabledModelKeys: string[];
  activeModelKey: string;
  activeThinking: string;
  defaultModelKey: string;
  titleSummaryModel: string;

  // Relay & Devices & Plugins
  relayUrl: string;
  pairingHint: PairingTarget | null;
  trustedDevices: TrustedDeviceSummary[];
  hostFleetDeviceSync: boolean;
  relayFleetSyncEnabled: boolean;
  hostFleetSyncSaving: boolean;
  revokingDevice: { id: string } | null;
  enabledPlugins: Record<string, boolean>;
  magicContextConfig: MagicContextConfigResult | null;
  piSettings: PiSettingsState | null;
  piSettingsLoading: boolean;
  piSettingsSaving: boolean;
  diskUsage: HostDiskUsageResult | null;
  diskUsageLoading: boolean;

  // Self-update (Client: Web/Desktop/Mobile + Host daemon via Relay)
  clientUpdate: ClientUpdateStatus;
  hostUpdate: HostUpdateStatus | null;

  // Desktop local environment (Host + Pi install/update) & connected Host Pi kernel updater
  desktopEnv: DesktopEnvStatus | null;
  desktopEnvLoading: boolean;
  desktopRuntimeTask: 'host' | 'pi' | 'dependencies' | 'search' | 'start' | 'stop' | null;
  desktopInstallLog: string;
  desktopHostStartError: string;
  desktopInstallProgress: string;
  desktopInstallCancel: (() => Promise<void>) | null;
  hostPiInfo: PiRuntimeInfo | null;
  hostPiLoading: boolean;
  hostPiUpdating: boolean;
  hostPiOutput: string;

  // Modals & toast
  activeSheet: null | 'features' | 'pair' | 'picker' | 'mermaid';
  mermaidModalSvg: string;
  toastText: string | null;
  pendingUiRequests: ExtensionUiRequestItem[];

  // Actions
  bootstrapConnection: () => Promise<void>;
  checkClientUpdate: (opts?: { silent?: boolean }) => Promise<void>;
  applyClientUpdate: () => Promise<void>;
  handleRelayUpdateSignal: (evt: { target: UpdateTarget; version: string; buildId: string }) => void;
  fetchHostUpdateStatus: () => Promise<HostUpdateStatus | null>;
  checkHostUpdate: (applyIfAvailable?: boolean) => Promise<HostUpdateStatus | null>;
  applyHostUpdate: (force?: boolean) => Promise<HostUpdateStatus | null>;
  setHostAutoUpdate: (enabled: boolean) => Promise<void>;
  fetchDesktopEnvStatus: (opts?: {
    checkLatest?: boolean;
    piPackage?: string;
    silent?: boolean;
  }) => Promise<DesktopEnvStatus | null>;
  repairDesktopDependencies: (mode?: 'search') => Promise<DesktopInstallResult | null>;
  installDesktopLocalHost: (opts?: { relayUrl?: string; packageSpec?: string }) => Promise<DesktopInstallResult | null>;
  installOrUpdateDesktopPi: (opts?: LocalPiInstallOptions) => Promise<DesktopInstallResult | null>;
  startDesktopLocalHost: (opts?: {
    relayUrl?: string;
    port?: number;
    relaySecret?: string;
    hostName?: string;
  }) => Promise<void>;
  stopDesktopLocalHost: () => Promise<void>;
  checkDesktopHostExit: (isCurrent: () => boolean) => Promise<void>;
  fetchHostPiInfo: (opts?: {
    checkLatest?: boolean;
    packageName?: string;
    silent?: boolean;
  }) => Promise<PiRuntimeInfo | null>;
  updateHostPi: (packageSpec?: string) => Promise<PiUpdateResult | null>;
  connectSavedHost: (hostId: string, newRelayUrl?: string) => Promise<void>;
  pairHost: (params: {
    signal?: AbortSignal;
    relayUrl: string;
    credentialHash: string;
    expectedHostSignPub: string;
    onSasReady?: (sasCode: string, hostId: string) => void;
    onPaired?: (hostId: string) => void;
    onError?: (message: string) => void;
  }) => Promise<void>;
  respondExtensionUi: (
    request: ExtensionUiRequestItem | string,
    response: { value?: unknown; confirmed?: boolean; cancelled?: boolean }
  ) => Promise<void>;
  showToast: (msg: string) => void;
  setThemePref: (pref: 'light' | 'dark' | 'system') => void;
  setPreset: (preset: string) => void;
  setCustomHue: (hue: number) => void;
  setChatFontSize: (size: AppState['chatFontSize']) => void;
  setMotionLevel: (level: AppState['motionLevel']) => void;
  toggleFoldSteps: () => void;
  setLeftPref: (p: LeftPref) => void;
  setLeftOpenOverlay: (open: boolean) => void;
  setRightOpen: (open: boolean) => void;
  setRightExpanded: (exp: boolean) => void;
  setRightView: (v: 'overview' | 'detail') => void;
  setDetailTab: (tab: string) => void;
  toggleOverviewWidget: (widgetId: string, currentActiveIds: string[]) => void;
  moveOverviewWidget: (widgetId: string, dir: -1 | 1, currentActiveIds: string[]) => void;
  reorderOverviewWidget: (widgetId: string, toIndex: number, currentActiveIds: string[]) => void;
  resetOverviewWidgets: () => void;
  setLeftWidth: (w: number, persist?: boolean) => void;
  setRightWidth: (w: number, persist?: boolean) => void;
  setResizing: (side: null | 'left' | 'right', willCollapse?: boolean) => void;
  resetLayoutWidths: () => void;
  openSettings: (page?: SettingsPage, providerId?: string | null, modelId?: string | null) => void;
  closeSettings: () => void;
  setSettingsPage: (page: SettingsPage, providerId?: string | null, modelId?: string | null) => void;
  selectHost: (hostId: string) => void;
  selectChat: (chatId: string | null) => void;
  startNewChatInWorkspace: (wsId?: string) => void;
  loadOlderTurns: (chatId: string) => Promise<void>;
  loadNewerTurns: (chatId: string) => Promise<void>;
  jumpToLatestTurns: (chatId: string) => Promise<void>;
  setBlankWsId: (wsId: string) => void;
  setSidebarWorkspaceId: (wsId: string | null) => void;
  setSidebarFilter: (f: 'all' | 'running' | 'unread') => void;
  setSidebarSearch: (q: string) => void;
  toggleGroupByWorkspace: () => void;
  toggleSteerMode: () => void;
  setActiveSheet: (s: null | 'features' | 'pair' | 'picker' | 'mermaid', svg?: string) => void;
  setRelayUrl: (url: string) => void;
  consumePairingLink: () => void;
  clearPairingHint: () => void;
  // Chat interactions
  pendingDraftRestore: { hostId: string; chatId: string; text: string; seq: number; force?: boolean; focus?: boolean } | null;
  clearPendingDraftRestore: () => void;
  sendMessageOrCommand: (text: string, attachments?: PreparedAttachments) => boolean;
  abortActiveChat: () => void;
  rewindTurn: (turnId: string, opts?: { resendText?: string }) => Promise<{ ok: boolean; text?: string }>;
  forkFromTurn: (turnId: string) => Promise<boolean>;
  renameActiveChat: (title: string) => void;
  renameChat: (chatId: string, title: string) => void;
  togglePinChat: (chatId: string) => void;
  setArchiveChat: (chatId: string, archived: boolean) => void;
  deleteChat: (chatId: string) => Promise<boolean>;
  restoreAllArchivedChats: () => void;
  deleteAllArchivedChats: () => Promise<{ succeeded: number; alreadyGone: number; failed: number }>;
  fetchDiskUsage: () => Promise<HostDiskUsageResult | null>;
  // Provider/Model actions
  selectModel: (modelKey: string, thinking?: string) => Promise<boolean>;
  togglePinModel: (providerId: string, modelId: string) => Promise<boolean>;
  setDefaultModel: (modelKey: string) => Promise<boolean>;
  setTitleSummaryModel: (modelKey: string) => Promise<boolean>;
  updateProviderConfig: (
    providerId: string,
    patch: { baseUrl?: string; apiKey?: string; headers?: ProviderHeaderEntry[] }
  ) => Promise<boolean>;
  testProvider: (params: {
    providerId: string;
    api?: string;
    baseUrl?: string;
    apiKey?: string;
    headers?: ProviderHeaderEntry[];
    modelId?: string;
  }) => Promise<ProviderTestResult>;
  addCustomProvider: (prov: {
    name: string;
    id: string;
    api: string;
    baseUrl: string;
    apiKey?: string;
    headers: ProviderHeaderEntry[];
  }) => Promise<string | null>;
  deleteCustomProvider: (providerId: string) => Promise<boolean>;
  addCustomModel: (providerId: string, model: PiModelEntry) => Promise<boolean>;
  updateModelConfig: (
    providerId: string,
    modelId: string,
    patch: {
      name?: string;
      contextWindow?: number;
      maxTokens?: number;
      reasoning?: boolean;
      thinkingLevels?: string[];
      resetThinkingLevels?: boolean;
      vision?: boolean;
      video?: boolean;
    }
  ) => Promise<boolean>;
  deleteCustomModel: (providerId: string, modelId: string) => Promise<boolean>;
  revokeDevice: (deviceId: string) => Promise<boolean>;
  setHostFleetDeviceSync: (enabled: boolean) => Promise<boolean>;
  togglePlugin: (key: string) => void;
  fetchMagicContextConfig: () => Promise<MagicContextConfigResult | null>;
  updateMagicContextConfig: (patch: MagicContextConfigUpdateParams) => Promise<MagicContextConfigResult | null>;
  fetchPiSettings: (opts?: { silent?: boolean }) => Promise<PiSettingsState | null>;
  updateGlobalPiSettings: (profile: PiRuntimeProfile) => Promise<PiSettingsApplyResult | null>;
  updateHostPiOverride: (
    overrideEnabled: boolean,
    profile?: PiRuntimeProfile | null
  ) => Promise<PiSettingsApplyResult | null>;
  listHostDirectory: (path: string, page?: WorkspaceListOptions) => Promise<HostDirectoryListing | null>;
  createHostDirectory: (parentPath: string, name: string) => Promise<{ path: string; name: string } | null>;
  addWorkspaceToActiveHost: (
    name: string,
    dirPath: string,
    opts?: { openBlankChat?: boolean }
  ) => Promise<WorkspaceItem | null>;
  renameWorkspace: (wsId: string, name: string) => Promise<boolean>;
  removeWorkspace: (wsId: string) => Promise<boolean>;
  hydrateFromLiveHost: (hostId: string, opts?: { attemptId?: number; relayUrl?: string; retry?: number }) => Promise<void>;
  handleLiveHostEvent: (msg: HostRpcMessage) => void;
}
