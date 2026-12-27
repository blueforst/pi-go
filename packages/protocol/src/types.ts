import type { UsageRange } from './usage.js';
import type { AttachmentRequest } from './attachments.js';
import type { HandshakeAckMessage, HandshakeInitMessage } from './channel.js';
import type { MagicContextConfigUpdateParams, MagicContextSettings } from './magic-context.js';
import type { PiProfileEnvelope, PiRuntimeProfile, PiSettingsState } from './pi-settings.js';
import type {
  HostHubTelemetry,
  HostUpdateStatus,
  RelayHubCommand,
  RelayHubPolicy,
  UpdateTarget
} from './updates.js';

// ============================================================================
// 1. One-time pairing link (#pair=<base64url>)
// ============================================================================
/** Deadline for an already initiated manual pairing, independent of short code TTL. */
export const PAIR_APPROVAL_TIMEOUT_MS = 120_000;
export const MIN_PAIR_TTL_SEC = 15;
export const MAX_PAIR_TTL_SEC = 300;

export type PairingLinkPayload = {
  hostId: string;
  hostName: string;
  hostSignPub: string;
  relayUrl?: string;
  lanUrls?: string[];
} & ({ v: 2; token: string } | { v: 1; code: string });

// ============================================================================
// 2. Relay Control Protocol (E2EE Blind Forwarding + Host Control Hub)
// ============================================================================
export interface DiscoveredRelayHost {
  hostId: string;
  hostName: string;
  hostSignPub: string;
  platform?: string;
}

export interface RevokedDeviceTombstone {
  publicKey: string;
  revokedAt: string;
  revokedByHostId?: string;
}

export interface RelayFleetTrustedDevicesEnvelope {
  devices: TrustedDeviceSummary[];
  revoked: RevokedDeviceTombstone[];
  revision: number;
  updatedAt: string;
  updatedByHostId?: string;
  updatedByHostName?: string;
}

export type RelayHostToServerMessage =
  | {
      type: 'host_register';
      hostId: string;
      hostName: string;
      hostSignPub: string;
      relaySecret: string;
      allowedClientPubKeys: string[];
      fleetDeviceSync?: boolean;
      trustedDevices?: TrustedDeviceSummary[];
      telemetry?: HostHubTelemetry;
    }
  | {
      type: 'host_telemetry';
      telemetry: HostHubTelemetry;
    }
  | { type: 'host_confirm_restart'; id: string; version: string; buildId: string; sha256: string }
  | {
      type: 'host_pi_defaults_update';
      profile: PiRuntimeProfile;
      baseRevision?: number;
    }
  | {
      type: 'host_trusted_devices_push';
      op: 'upsert';
      device: TrustedDeviceSummary;
    }
  | {
      type: 'host_trusted_devices_push';
      op: 'revoke';
      publicKey: string;
      deviceId?: string;
      /** Original Host removal time, including after offline delivery. */
      revokedAt?: string;
    }
  | {
      type: 'host_fleet_sync_mode';
      fleetDeviceSync: boolean;
      trustedDevices?: TrustedDeviceSummary[];
    }
  | {
      type: 'hub_command_result';
      commandId: string;
      ok: boolean;
      message?: string;
      error?: string;
      telemetry?: HostHubTelemetry;
    }
  | {
      type: 'host_whitelist_sync';
      allowedClientPubKeys: string[];
    }
  | {
      type: 'host_pair_code_register';
      linkVersion?: 2;
      codeHash: string;
      ttlSec: number;
    }
  | {
      type: 'host_pair_code_clear';
    }
  | {
      type: 'relay_signal';
      connId: string;
      payload: HandshakeAckMessage | { type: 'pair_approved' } | { type: 'pair_rejected'; reason?: string; retryable?: boolean };
    };

export type RelayClientToServerMessage =
  | {
      type: 'client_presence_init';
      clientPubKey: string;
      hostIds: string[];
      /** When true, Relay returns all online hosts on this Relay that trust clientPubKey (zero leak for untrusted keys). */
      discover?: boolean;
    }
  | {
      type: 'client_presence_auth';
      signature: string;
    }
  | {
      type: 'client_connect_host';
      connId: string;
      hostId: string;
      hello: HandshakeInitMessage;
    }
  | {
      type: 'client_pair_lookup';
      connId: string;
      codeHash: string;
      hello: HandshakeInitMessage;
    };

export type RelayServerToHostMessage =
  | { type: 'host_registered'; hostId: string }
  | { type: 'host_error'; error: string }
  | { type: 'client_connected'; connId: string; clientIp: string; hello: HandshakeInitMessage; viaPairCode?: boolean }
  | { type: 'client_disconnected'; connId: string }
  | { type: 'update_available'; target: 'host'; version: string; buildId: string }
  | { type: 'hub_policy'; policy: RelayHubPolicy }
  | { type: 'hub_restart_confirmation'; id: string; allowed: boolean }
  | { type: 'hub_pi_defaults'; defaults: PiProfileEnvelope }
  | { type: 'hub_trusted_devices'; fleet: RelayFleetTrustedDevicesEnvelope }
  | { type: 'hub_command'; commandId: string; command: RelayHubCommand };

export type RelayServerToClientMessage =
  | { type: 'presence_challenge'; nonce: string }
  | { type: 'presence_snapshot'; onlineHostIds: string[]; hosts?: DiscoveredRelayHost[] }
  | { type: 'host_presence'; hostId: string; online: boolean; host?: DiscoveredRelayHost }
  | { type: 'relay_signal'; connId: string; payload: HandshakeAckMessage | { type: 'pair_approved' } | { type: 'pair_rejected'; reason?: string; retryable?: boolean } }
  | { type: 'relay_error'; connId?: string; code: string; message: string }
  | { type: 'peer_disconnected'; connId: string; reason?: 'host_offline' | 'revoked' | 'host_replaced' }
  | { type: 'update_available'; target: UpdateTarget; version: string; buildId: string };

/**
 * Binary relay envelope wrapping an E2EE wire frame for multiplexing over one Host WS:
 * [0]      0x52 ('R')
 * [1]      connId UTF-8 byte length (<= 255)
 * [2..2+L] connId UTF-8 bytes
 * [2+L..]  raw E2EE wire frame (Relay cannot decrypt!)
 */
export function wrapRelayBinary(connId: string, e2eeFrame: Uint8Array): Uint8Array {
  const idBytes = new TextEncoder().encode(connId);
  if (idBytes.length > 255) throw new Error('connId too long');
  const out = new Uint8Array(2 + idBytes.length + e2eeFrame.length);
  out[0] = 0x52;
  out[1] = idBytes.length;
  out.set(idBytes, 2);
  out.set(e2eeFrame, 2 + idBytes.length);
  return out;
}

export function unwrapRelayBinary(packet: Uint8Array): { connId: string; e2eeFrame: Uint8Array } {
  if (packet.length < 3 || packet[0] !== 0x52) {
    throw new Error('Invalid relay binary envelope');
  }
  const len = packet[1]!;
  if (packet.length < 2 + len) {
    throw new Error('Truncated relay binary envelope');
  }
  const connId = new TextDecoder().decode(packet.subarray(2, 2 + len));
  return { connId, e2eeFrame: packet.subarray(2 + len) };
}

// ============================================================================
// 3. E2EE Application Protocol (Client <-> Host inside encrypted frames)
// ============================================================================
export interface WorkspaceRecord {
  id: string;
  name: string;
  path: string;
  branch?: string;
  createdAt: string;
}

export interface SessionSummary {
  id: string;
  workspaceId: string;
  workspacePath: string;
  title: string;
  updatedAt: string;
  messageCount: number;
  running: boolean;
  model?: string;
  thinkingLevel?: string;
  preview?: string;
  pinned?: boolean;
  archived?: boolean;
  sizeBytes?: number;
}

export interface DiskUsageCategory {
  key: string;
  label: string;
  path: string;
  bytes: number;
  fileCount: number;
  /** At least one directory or file could not be measured. */
  incomplete?: boolean;
}

export interface HostDiskUsageResult {
  totalBytes: number;
  sessionCount: number;
  archivedCount: number;
  categories: DiskUsageCategory[];
  measuredAt: string;
}

export interface SlashCommandInfo {
  name: string;
  description: string;
  source: 'builtin' | 'extension' | 'skill' | 'prompt';
  usage?: string;
}

export interface ProviderHeaderEntry {
  key: string;
  value: string;
}

export interface PiModelEntry {
  id: string;
  name: string;
  shortName?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  thinkingLevels?: string[];
  defaultThinkingLevels?: string[];
  thinkingLevelsCustom?: boolean;
  vision?: boolean;
  video?: boolean;
  pinned?: boolean;
  custom?: boolean;
}

export interface PiProviderEntry {
  id: string;
  name: string;
  custom: boolean;
  api: string;
  baseUrl: string;
  authType: 'none' | 'oauth' | 'apikey' | 'env' | 'custom';
  authLabel: string;
  headers: ProviderHeaderEntry[];
  builtinHeaders?: ProviderHeaderEntry[];
  models: PiModelEntry[];
}

export interface TrustedDeviceSummary {
  id: string;
  name: string;
  platform: string;
  publicKey: string;
  addedAt: string;
  lastSeenAt?: string;
}

export interface ProviderTestResult {
  ok: boolean;
  latencyMs: number;
  statusCode?: number;
  message: string;
  endpoint?: string;
  modelCount?: number;
}

export interface WorkspaceFileEntry {
  name: string;
  relativePath: string;
  isDir: boolean;
  size?: number;
  mtime?: string;
  unavailable?: boolean;
}

export type WorkspaceListOptions = {
  /** Only pagination and filtering should reuse the current directory listing. */
  snapshotId?: string;
  offset?: number;
  limit?: number;
  query?: string;
};

export interface WorkspaceFileListing {
  path: string;
  relativePath: string;
  entries: WorkspaceFileEntry[];
  snapshotId?: string;
  offset?: number;
  totalEntries?: number;
}

export interface HostDirectoryListing {
  path: string;
  parent?: string;
  directories: Array<{ name: string; path: string }>;
  snapshotId?: string;
  offset?: number;
  totalEntries?: number;
}

export interface WorkspaceFileReadResult {
  relativePath: string;
  content: string;
  truncated: boolean;
  binary: boolean;
  size: number;
  lineCount: number;
}

export const WORKSPACE_GIT_PAGE_SIZE = 60;
export const WORKSPACE_PREVIEW_LINES = 180;

export type WorkspaceGitOptions = {
  summaryOnly?: boolean;
  /** With summaryOnly, list paths and statuses without opening files to count lines. */
  deferCounts?: boolean;
  /** Reuse a short-lived listing. Send the displayed offset when expanding a file. */
  snapshotId?: string;
  file?: string;
  /** A staged deletion and an untracked replacement can share a path. */
  fileStatus?: WorkspaceGitChange['status'];
  /** Limit an individual patch to HEAD → index or index → working tree. Defaults to the net change. */
  patchMode?: 'staged' | 'unstaged';
  /** Opt in to a bounded single-file preview, then navigate the same snapshot. */
  patchPage?: 'first' | { id: string; index: number };
  /** Case-insensitive substring of the new or original relative path. */
  query?: string;
  offset?: number;
};

export interface WorkspaceGitChange {
  path: string;
  originalPath?: string;
  status: 'M' | 'A' | 'D' | 'R' | '?' | 'U';
  /** Mixed files have edits both in the index and in the working tree. */
  staging?: 'staged' | 'mixed';
  added: number;
  deleted: number;
  diff: string;
  diffDeferred?: boolean;
  diffTruncated?: boolean;
  /** Zero-based page, one-based lines. A long line can span several pages. */
  diffPage?: { id: string; index: number; pages: number; firstLine: number; lastLine: number; totalLines: number };
  diffWarning?: string;
  countsPartial?: boolean;
}

export interface WorkspaceGitChangesResult {
  isGitRepo: boolean;
  branch: string;
  files: WorkspaceGitChange[];
  snapshotId?: string;
  /** added/deleted are placeholders until counts or an individual patch are requested. */
  countsDeferred?: boolean;
  offset?: number;
  totalFiles?: number;
  matchedFiles?: number;
}

export interface WorkspaceGitBranchItem {
  name: string;
  current: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
  lastCommitHash: string;
  lastCommitSubject: string;
  lastCommitDate: string;
  isRemote?: boolean;
}

export interface WorkspaceGitCommitItem {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  relativeDate: string;
}

export const WORKSPACE_BRANCH_PAGE_SIZE = 30;

export interface WorkspaceGitBranchPage {
  localOffset?: number;
  /** Omit to count matching remote branches without sending their rows. */
  remoteOffset?: number;
  query?: string;
  snapshotId?: string;
}

export interface WorkspaceGitBranchesResult {
  isGitRepo: boolean;
  currentBranch: string;
  detached?: boolean;
  /** The switch succeeded. Request a fresh list outside the worktree lock. */
  refreshRequired?: boolean;
  local: WorkspaceGitBranchItem[];
  remote: WorkspaceGitBranchItem[];
  recentCommits: WorkspaceGitCommitItem[];
  /** Absent on older Hosts and unpaged requests. Totals include all matches. */
  page?: {
    localOffset: number;
    remoteOffset?: number;
    localTotal: number;
    remoteTotal: number;
    snapshotId?: string;
  };
}

export interface SessionTreeNode {
  id: string;
  parentId?: string;
  type: string;
  role?: string;
  preview: string;
  timestamp?: string;
  model?: string;
  depth: number;
  isLeaf?: boolean;
  usage?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: number;
  };
}

export interface SessionUsageSummary {
  totalInput: number;
  totalOutput: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  totalCost: number;
  latestInput: number;
  turnCount: number;
}

export interface SessionTreeResult {
  sessionId: string;
  /** Empty when the client only requested cumulative usage. */
  nodes: SessionTreeNode[];
  usage: SessionUsageSummary;
  /** Count across the entire session, even when older tree nodes are omitted. */
  totalCompactions?: number;
  totalNodes?: number;
  truncated?: boolean;
}

export interface CtxCompartmentSummary {
  sequence: number;
  startMessage: number;
  endMessage: number;
  title: string;
  importance?: number;
  episodeType?: string;
}

export interface CtxStatusDetails {
  sessionId?: string;
  projectIdentity?: string;
  activeProfile?: string | null;
  statusLine?: string;
  historianModel?: string;
  activeTags?: number;
  droppedTags?: number;
  totalBytes?: number;
  pendingOps?: number;
  compartmentCount?: number;
  lastCompartmentRange?: string | null;
  compartments?: CtxCompartmentSummary[];
  memoryCount?: number;
  noteCount?: number;
  systemPromptTokens?: number;
  conversationTokens?: number;
  toolCallTokens?: number;
  protectedTokens?: number;
  dreamer?: {
    enabled?: boolean;
    scheduleSummary?: string | null;
    lastRunAt?: number | null;
  };
  historian?: {
    runs?: number;
    inProgress?: boolean;
    lastFailureAt?: number | null;
    lastError?: string | null;
    failureCount?: number;
  };
}

export interface CtxStatusParsedFields {
  contextText?: string;
  usagePercentage?: number;
  inputTokens?: number;
  usableContextTokens?: number;
  cacheLifetime?: string;
  automaticCompression?: string;
  historyCompression?: string;
  reclaimable?: string;
  memorySummary?: string;
  searchIndexing?: string;
  windowSource?: string;
  configGeneration?: string;
  historianRunner?: string;
  dreamerRunner?: string;
  warnings: string[];
}

export interface CtxStatusResult {
  installed: boolean;
  sessionId: string | null;
  fetchedAt: number;
  level?: 'info' | 'success' | 'warning' | 'error';
  rawText: string;
  fields: CtxStatusParsedFields;
  details?: CtxStatusDetails;
  availableCommands: string[];
  error?: string;
}

export interface MagicContextConfigResult {
  installed: boolean;
  configPath: string;
  enabled: boolean;
  historianModel: string;
  dreamerEnabled: boolean;
  dreamerModel: string;
  executeThresholdPct: number;
  settings?: MagicContextSettings;
  perModelMapKeys?: string[];
  rawJsonc?: string;
}

export type ClientRpcRequest =
  | AttachmentRequest
  | { id: string; method: 'host.info' }
  | { id: string; method: 'host.updateSettings'; params: { titleSummaryModel?: string; autoUpdate?: boolean } }
  | { id: string; method: 'host.updateStatus' }
  | { id: string; method: 'host.checkUpdate'; params?: { applyIfAvailable?: boolean } }
  | { id: string; method: 'host.applyUpdate'; params?: { force?: boolean } }
  | { id: string; method: 'host.piInfo'; params?: { checkLatest?: boolean; packageName?: string } }
  | { id: string; method: 'host.updatePi'; params?: { packageSpec?: string } }
  | { id: string; method: 'workspaces.list' }
  | { id: string; method: 'workspaces.add'; params: { path: string; name?: string } }
  | { id: string; method: 'workspaces.rename'; params: { id: string; name: string } }
  | { id: string; method: 'workspaces.remove'; params: { id: string } }
  | { id: string; method: 'workspaces.files'; params: { workspaceId: string; subPath?: string } & WorkspaceListOptions }
  | { id: string; method: 'workspaces.readFile'; params: { workspaceId: string; relativePath: string } }
  | { id: string; method: 'workspaces.gitChanges'; params: { workspaceId: string } & WorkspaceGitOptions }
  | { id: string; method: 'workspaces.gitBranches'; params: { workspaceId: string; page?: WorkspaceGitBranchPage } }
  | { id: string; method: 'workspaces.gitCheckout'; params: { workspaceId: string; branch: string; create?: boolean; refreshSeparately?: boolean } }
  | { id: string; method: 'directoryPicker.list'; params: { path?: string } & WorkspaceListOptions }
  | { id: string; method: 'directoryPicker.createDirectory'; params: { parentPath: string; name: string } }
  | { id: string; method: 'sessions.list'; params?: { workspaceId?: string } }
  | {
      id: string;
      method: 'sessions.get';
      params: {
        sessionId: string;
        lastSeq?: number;
        streamId?: string;
        tailTurns?: number;
        maxEntries?: number;
        beforeEntryIndex?: number;
        afterEntryIndex?: number;
        /** One-based forward cursor for live turns without a persisted entry index. */
        firstTurn?: number;
        compactToolResults?: boolean;
        /** Return pagination boundaries without decoding or sending message bodies. */
        rangesOnly?: boolean;
      };
    }
  | { id: string; method: 'sessions.tree'; params: { sessionId: string; summaryOnly?: boolean } }
  | { id: string; method: 'sessions.ctxStatus'; params?: { sessionId?: string; workspaceId?: string; refresh?: boolean } }
  | { id: string; method: 'plugins.magicContext.getConfig' }
  | {
      id: string;
      method: 'plugins.magicContext.updateConfig';
      params: MagicContextConfigUpdateParams;
    }
  | { id: string; method: 'sessions.operation'; params: { operationId: string } }
  | { id: string; operationId?: string; method: 'sessions.create'; params: { attachmentIds?: string[]; workspaceId: string; prompt: string; model?: string; thinkingLevel?: string } }
  | { id: string; operationId?: string; method: 'sessions.prompt'; params: { attachmentIds?: string[]; sessionId: string; text: string; streamingBehavior?: 'steer' | 'followUp' } }
  | { id: string; method: 'sessions.abort'; params: { sessionId: string } }
  | { id: string; method: 'sessions.compact'; params: { sessionId: string } }
  | { id: string; method: 'sessions.rename'; params: { sessionId: string; title: string } }
  | { id: string; method: 'sessions.setMeta'; params: { sessionId: string; pinned?: boolean; archived?: boolean } }
  | { id: string; method: 'sessions.delete'; params: { sessionId: string } }
  | {
      id: string;
      method: 'sessions.fork';
      params: { sessionId: string; entryId?: string; userIndexFromEnd?: number; expectedText?: string };
    }
  | {
      id: string;
      method: 'sessions.rewind';
      params: { sessionId: string; entryId?: string; userIndexFromEnd?: number; expectedText?: string; expectedUserTurns?: number; requireAttachments?: boolean };
    }
  | { id: string; method: 'sessions.setModel'; params: { sessionId: string; providerId: string; modelId: string; thinkingLevel?: string } }
  | { id: string; method: 'host.usage'; params?: { range?: UsageRange; refresh?: boolean } }
  | { id: string; method: 'host.diskUsage'; params?: Record<string, never> }
  | { id: string; method: 'commands.list'; params: { workspaceId?: string; sessionId?: string } }
  | { id: string; method: 'providers.list' }
  | { id: string; method: 'providers.upsert'; params: { provider: { id: string; name: string; custom: boolean; api: string; baseUrl: string; apiKey?: string; headers: ProviderHeaderEntry[] } } }
  | { id: string; method: 'providers.test'; params: { providerId: string; api?: string; baseUrl?: string; apiKey?: string; headers?: ProviderHeaderEntry[]; modelId?: string } }
  | { id: string; method: 'providers.delete'; params: { providerId: string } }
  | { id: string; method: 'models.addCustom'; params: { providerId: string; model: PiModelEntry } }
  | {
      id: string;
      method: 'models.update';
      params: {
        providerId: string;
        modelId: string;
        patch: {
          name?: string;
          contextWindow?: number;
          maxTokens?: number;
          reasoning?: boolean;
          thinkingLevels?: string[];
          resetThinkingLevels?: boolean;
          vision?: boolean;
          video?: boolean;
        };
      };
    }
  | { id: string; method: 'models.deleteCustom'; params: { providerId: string; modelId: string } }
  | { id: string; method: 'models.setEnabled'; params: { enabledModels: string[]; defaultModel?: string } }
  | { id: string; method: 'devices.list' }
  | { id: string; method: 'devices.revoke'; params: { deviceId: string } }
  | { id: string; method: 'devices.setFleetSync'; params: { enabled: boolean } }
  | { id: string; method: 'pair.startWindow'; params?: { ttlSec?: number } }
  | { id: string; method: 'pair.decide'; params: { pendingId: string; approve: boolean } }
  | { id: string; method: 'piSettings.get' }
  | { id: string; method: 'piSettings.updateGlobal'; params: { profile: PiRuntimeProfile } }
  | {
      id: string;
      method: 'piSettings.updateHostOverride';
      params: { overrideEnabled: boolean; profile?: PiRuntimeProfile | null };
    }
  | { id: string; method: 'extensionUi.list'; params?: { sessionId?: string } }
  | {
      id: string;
      method: 'extensionUi.respond';
      params: { sessionId: string; requestId: string; value?: unknown; confirmed?: boolean; cancelled?: boolean };
    };

export type HostRpcMessage =
  | { type: 'rpc_response'; id: string; ok: true; data: unknown }
  | { type: 'rpc_response'; id: string; ok: false; error: string }
  | { type: 'session_event'; sessionId: string; seq: number; streamId?: string; event: Record<string, unknown> }
  | { type: 'extension_ui_request'; sessionId: string; requestId: string; kind: 'select' | 'confirm' | 'input' | 'editor'; payload: Record<string, unknown> }
  | { type: 'ui_request_resolved'; sessionId: string; requestId: string }
  | { type: 'pair_request_incoming'; pendingId: string; deviceName: string; platform: string; clientIp: string; sasCode: string }
  | { type: 'endpoints_updated'; relayUrl?: string; lanUrls?: string[] }
  | { type: 'host_update_status'; status: HostUpdateStatus }
  | { type: 'pi_settings_updated'; state: PiSettingsState }
  | {
      type: 'devices_updated';
      devices: TrustedDeviceSummary[];
      fleetDeviceSync: boolean;
      relayFleetSyncEnabled: boolean;
    };
