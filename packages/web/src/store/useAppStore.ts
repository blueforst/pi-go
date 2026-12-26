import { create } from 'zustand';
import { rebindComposerDraft, restoreComposerDraft, setComposerDraft } from './composerDrafts';
import { liveTailSize, mergeHistoryPage, trimInactiveHistories, type HistoryRequest, type HistorySnapshot, type HistoryDelta } from './sessionHistory';
export {
  MAX_LOADED_TURNS_IN_MEMORY, MAX_LOADED_STEPS_IN_MEMORY, MAX_INACTIVE_CHAT_TURNS, MAX_INACTIVE_CHAT_STEPS,
  countTurnSteps, turnStepWeight
} from './sessionHistory';
import {
  base64UrlToBytes,
  bytesToUtf8,
  clampThinkingLevel,
  normalizeShortCode,
  isTerminalSessionEvent,
  DEFAULT_REASONING_THINKING_LEVELS,
  type DiscoveredRelayHost,
  type HostDiskUsageResult,
  type HostRpcMessage,
  type HostUpdateStatus,
  type MagicContextConfigResult,
  type MagicContextConfigUpdateParams,
  type PairingLinkPayload,
  type PiModelEntry,
  type PiProviderEntry,
  type PiRuntimeInfo,
  type PiRuntimeProfile,
  type PiSettingsApplyResult,
  type PiSettingsState,
  type PiUpdateResult,
  type ProviderHeaderEntry,
  type ProviderTestResult,
  type SlashCommandInfo,
  type TrustedDeviceSummary,
  type UpdateTarget
} from '@pi-go/protocol';
import { LAYOUT_LIMITS, type LeftPref } from '../lib/layout';
import { DEFAULT_OVERVIEW_WIDGET_IDS } from '../lib/overviewWidgets';
import {
  detectPlatformBridge,
  type DesktopEnvStatus,
  type DesktopInstallResult
} from '../lib/platform';
import { DeliveryUnknownError } from '../lib/delivery';
import { PiGoTransport } from '../lib/transport';
import { isLocalHostRoute, localHostPort, relayAddress } from '../lib/connectionAddress';
import { workspacePathKey } from '../lib/workspacePath';
import { computeToolEditStats, deriveChangedFilesFromSteps, formatEditDiff } from '../lib/toolSteps';
import {
  applyReadyClientUpdate,
  createInitialClientUpdateStatus,
  runClientUpdateCheck,
  type ClientUpdateStatus
} from '../lib/updater';

export interface TurnUsage {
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
  loadingNewerTurns?: boolean;
  totalTurns?: number;
  lastEventSeq?: number;
  lastEventStreamId?: string;
  seenStreamIds?: string[];
  turns: ChatTurn[];
  queuedMsg: string | null;
}

type SessionEventMessage = Extract<HostRpcMessage, { type: 'session_event' }>;
type ExtensionUiRequestItem = {
  sending?: boolean;
  sessionId: string;
  requestId: string;
  kind: 'select' | 'confirm' | 'input' | 'editor';
  payload: Record<string, unknown>;
};

interface EarlySessionEventBucket {
  events: SessionEventMessage[];
  overflowed: boolean;
  maxBufferedSeq: number;
  maxSeenSeq: number;
  streamId?: string;
  lastTerminalEvent?: SessionEventMessage;
}

interface ResyncSessionState {
  events: SessionEventMessage[];
  overflowed: boolean;
  maxObservedSeq: number;
  streamId?: string;
  lastTerminalEvent?: SessionEventMessage;
}

interface PendingStreamDelta {
  hostId: string;
  sessionId: string;
  replyDelta: string;
  thinkingDelta: string;
  firstTokenAt: number;
  maxSeq: number;
  streamId?: string;
}

let pendingCreateSeq = 0;
let liveTurnSeq = 0;
const MAX_EARLY_EVENT_SESSIONS = 32;
const MAX_EARLY_EVENTS_PER_SESSION = 200;
const MAX_SEEN_STREAM_IDS = 16;
const MAX_RESYNC_ATTEMPTS = 4;
export const DEFAULT_SESSION_TAIL_TURNS = 40;
export const DEFAULT_SESSION_PAGE_ENTRIES = 240;
const earlySessionEvents = new Map<string, EarlySessionEventBucket>();
const resyncingSessions = new Map<string, ResyncSessionState>();
const pendingStreamDeltas = new Map<string, PendingStreamDelta>();
// Only remember positions, never the chats or their history. A reorder,
// host switch or deletion invalidates a hint by construction.
const streamPositions = new Map<string, number>();
function streamChatIndex(chats: ChatItem[], id: string): number {
  const hint = streamPositions.get(id);
  if (hint !== undefined && chats[hint]?.id === id) return hint;
  const index = chats.findIndex(c => c.id === id);
  streamPositions.delete(id);
  if (index >= 0) {
    if (streamPositions.size >= 64) streamPositions.delete(streamPositions.keys().next().value!);
    streamPositions.set(id, index);
  }
  return index;
}

function streamChat(host: HostItem | undefined, id: string): ChatItem | undefined {
  return host?.chats[streamChatIndex(host.chats, id)];
}

let streamDeltaRafId: number | null = null;
let streamDeltaTimerId: ReturnType<typeof setTimeout> | null = null;

// Tracks live extension UI add/resolve races while hydrateFromLiveHost is in flight
let activeUiHydrateTracker: {
  added: Map<string, ExtensionUiRequestItem>;
  resolved: Set<string>;
} | null = null;

function uiRequestKey(sessionId: string, requestId: string): string {
  return JSON.stringify([sessionId, requestId]);
}

interface PendingCreateControl {
  queuedPrompts: Array<{ text: string; streamingBehavior: 'steer' | 'followUp' }>;
  abortRequested?: boolean;
}
const pendingCreateControls = new Map<string, PendingCreateControl>();

function isPendingChatId(id?: string | null): boolean {
  return Boolean(id && id.startsWith('pending-'));
}

function evaluateStreamSeq(
  chat: Pick<ChatItem, 'lastEventSeq' | 'lastEventStreamId' | 'seenStreamIds'>,
  evSeq: number,
  evStreamId?: string
):
  | { accept: false }
  | {
      accept: true;
      patch: Partial<Pick<ChatItem, 'lastEventSeq' | 'lastEventStreamId' | 'seenStreamIds'>>;
    } {
  const cleanStreamId = typeof evStreamId === 'string' && evStreamId.trim() ? evStreamId.trim() : undefined;
  const curStreamId = chat.lastEventStreamId;
  const seen = chat.seenStreamIds ?? [];

  if (cleanStreamId) {
    // Reject late events from an already-superseded worker stream instance
    if (seen.includes(cleanStreamId)) {
      return { accept: false };
    }
    if (!curStreamId) {
      if (evSeq > 0 && typeof chat.lastEventSeq === 'number' && evSeq <= chat.lastEventSeq) {
        // First time seeing a streamId after unstreamed events -> accept new stream if seq restarted,
        // otherwise keep monotonic check? If chat had no streamId, adopt this stream cleanly.
        return {
          accept: true,
          patch: { lastEventStreamId: cleanStreamId, lastEventSeq: evSeq }
        };
      }
      return {
        accept: true,
        patch: {
          lastEventStreamId: cleanStreamId,
          ...(evSeq > 0 ? { lastEventSeq: Math.max(chat.lastEventSeq ?? 0, evSeq) } : {})
        }
      };
    }
    if (cleanStreamId !== curStreamId) {
      // New worker stream instance (e.g. respawned after pool eviction or Host restart)
      const nextSeen = [...seen, curStreamId].slice(-MAX_SEEN_STREAM_IDS);
      return {
        accept: true,
        patch: {
          lastEventStreamId: cleanStreamId,
          seenStreamIds: nextSeen,
          lastEventSeq: evSeq > 0 ? evSeq : 0
        }
      };
    }
  }

  // Same stream (or legacy unstreamed events): deduplicate strictly by seq > 0
  if (evSeq > 0 && typeof chat.lastEventSeq === 'number' && evSeq <= chat.lastEventSeq) {
    return { accept: false };
  }
  return {
    accept: true,
    patch: evSeq > 0 ? { lastEventSeq: Math.max(chat.lastEventSeq ?? 0, evSeq) } : {}
  };
}

function bufferEarlySessionEvent(msg: SessionEventMessage): void {
  const sid = msg.sessionId;
  if (!sid || isPendingChatId(sid)) return;
  let bucket = earlySessionEvents.get(sid);
  if (!bucket) {
    if (earlySessionEvents.size >= MAX_EARLY_EVENT_SESSIONS) {
      const oldestKey = earlySessionEvents.keys().next().value;
      if (oldestKey) earlySessionEvents.delete(oldestKey);
    }
    bucket = {
      events: [],
      overflowed: false,
      maxBufferedSeq: 0,
      maxSeenSeq: 0,
      ...(msg.streamId ? { streamId: msg.streamId } : {})
    };
    earlySessionEvents.set(sid, bucket);
  }
  const seq = typeof msg.seq === 'number' && Number.isFinite(msg.seq) ? msg.seq : 0;
  if (msg.streamId && bucket.streamId && msg.streamId !== bucket.streamId) {
    // Newer stream arrived while still pending -> reset bucket for the newer stream
    bucket.events = [];
    bucket.overflowed = false;
    bucket.maxBufferedSeq = 0;
    bucket.maxSeenSeq = 0;
    bucket.lastTerminalEvent = undefined;
    bucket.streamId = msg.streamId;
  } else if (msg.streamId && !bucket.streamId) {
    bucket.streamId = msg.streamId;
  }
  if (seq > 0) {
    if (seq <= bucket.maxSeenSeq) return;
    bucket.maxSeenSeq = seq;
  }
  if (bucket.events.length < MAX_EARLY_EVENTS_PER_SESSION) {
    bucket.events.push(msg);
    if (seq > 0) {
      bucket.maxBufferedSeq = Math.max(bucket.maxBufferedSeq, seq);
    }
    return;
  }
  bucket.overflowed = true;
  if (isTerminalSessionEvent(msg.event)) {
    bucket.lastTerminalEvent = msg;
  }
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

interface SavedPairedHost {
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
  | 'data'
  | 'local-env'
  | 'hosts'
  | 'relay'
  | 'devices'
  | 'plugins'
  | 'plugin-magic-context'
  | 'about';

export const THINKING_LABELS: Record<string, string> = {
  off: '关',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大'
};

function resolveModelEntry(
  providers: PiProviderEntry[],
  rawModel?: string
): { key: string; model: PiModelEntry } | null {
  const clean = rawModel?.trim();
  if (!clean) return null;
  if (clean.includes('/')) {
    const slash = clean.indexOf('/');
    const provId = clean.slice(0, slash);
    const modelId = clean.slice(slash + 1);
    const prov = providers.find((p) => p.id === provId);
    const model = prov?.models.find((m) => m.id === modelId);
    if (prov && model) return { key: `${prov.id}/${model.id}`, model };
  }
  // Fallback: match bare modelId (preferring configured + pinned models)
  let fallback: { key: string; model: PiModelEntry } | null = null;
  for (const prov of providers) {
    for (const model of prov.models) {
      if (model.id !== clean) continue;
      const hit = { key: `${prov.id}/${model.id}`, model };
      if (prov.authType !== 'none' && model.pinned) return hit;
      if (!fallback || (prov.authType !== 'none' && !fallback.model.pinned)) {
        fallback = hit;
      }
    }
  }
  return fallback;
}

function formatModelWithThinking(
  providers: PiProviderEntry[],
  modelKey: string,
  thinkingLevel?: string
): string {
  const entry = resolveModelEntry(providers, modelKey);
  if (!entry) {
    return thinkingLevel && thinkingLevel !== 'off'
      ? `${modelKey} · ${THINKING_LABELS[thinkingLevel] || thinkingLevel}`
      : modelKey;
  }
  const lvls = entry.model.thinkingLevels && entry.model.thinkingLevels.length > 0
    ? entry.model.thinkingLevels
    : ['off'];
  const clamped = clampThinkingLevel(lvls, thinkingLevel);
  const showT = lvls.length > 1 || lvls[0] !== 'off';
  const name = entry.model.shortName || entry.model.name;
  return showT ? `${name} · ${THINKING_LABELS[clamped] || clamped}` : name;
}

export const BUILTIN_SLASH_COMMANDS: SlashCommandInfo[] = [
  { name: '/new', description: '新建空白对话', source: 'builtin' },
  { name: '/model', description: '切换模型与思考深度（已勾选模型）', source: 'builtin' },
  { name: '/compact', description: '压缩当前对话上下文', source: 'builtin' },
  { name: '/tree', description: '在右侧打开对话分支树', source: 'builtin' },
  { name: '/fork', description: '从指定或最近一条用户消息分叉出新对话', source: 'builtin', usage: '/fork [entryId]' },
  { name: '/name', description: '重命名当前对话', source: 'builtin', usage: '/name <新标题>' },
  { name: '/abort', description: '中止当前正在运行的生成', source: 'builtin' }
];

const PAIRED_HOSTS_KEY = 'pigo_paired_hosts_v1';
const OVERVIEW_WIDGETS_KEY = 'pigo_overview_widgets_v1';
const OVERVIEW_DISMISSED_KEY = 'pigo_overview_dismissed_v1';
const ENABLED_PLUGINS_KEY = 'pigo_enabled_plugins_v1';

const DEFAULT_ENABLED_PLUGINS: Record<string, boolean> = {
  trajectory: true,
  context: true,
  changes: true,
  files: true,
  tree: true,
  usage: true,
  magicContext: false
};

function loadEnabledPlugins(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(ENABLED_PLUGINS_KEY);
    if (!raw) return { ...DEFAULT_ENABLED_PLUGINS };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_ENABLED_PLUGINS };
    return { ...DEFAULT_ENABLED_PLUGINS, ...(parsed as Record<string, boolean>) };
  } catch {
    return { ...DEFAULT_ENABLED_PLUGINS };
  }
}

function hasSavedPluginPref(key: string): boolean {
  try {
    const raw = localStorage.getItem(ENABLED_PLUGINS_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return Boolean(parsed && typeof parsed === 'object' && key in parsed);
  } catch {
    return false;
  }
}

function saveEnabledPlugins(map: Record<string, boolean>): void {
  try {
    localStorage.setItem(ENABLED_PLUGINS_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function loadNum(key: string, fallback: number): number {
  try {
    const raw = localStorage.getItem(key);
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) ? n : fallback;
  } catch {
    return fallback;
  }
}

function loadStrArray(key: string, fallback: string[]): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return fallback;
    return parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    return fallback;
  }
}

function saveStrArray(key: string, arr: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(arr));
  } catch {
    // ignore storage quota errors
  }
}

function loadSavedHosts(): SavedPairedHost[] {
  try {
    const raw = localStorage.getItem(PAIRED_HOSTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is SavedPairedHost =>
        Boolean(x && typeof x === 'object' && typeof (x as SavedPairedHost).hostId === 'string')
    );
  } catch {
    return [];
  }
}

function savePairedHost(entry: SavedPairedHost, discovered = false): boolean {
  const saved = loadSavedHosts();
  // Discovery must not change the startup target or replace a previously pinned identity.
  if (discovered && saved.some(h => h.hostId === entry.hostId)) return false;
  const next = discovered ? [...saved, entry] : [entry, ...saved.filter(h => h.hostId !== entry.hostId)];
  try {
    localStorage.setItem(PAIRED_HOSTS_KEY, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

function extractTextContent(content: unknown): { text: string; thinking?: string } {
  if (typeof content === 'string') return { text: content };
  if (!Array.isArray(content)) return { text: '' };
  const texts: string[] = [];
  const thinks: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    if (p.type === 'text' && typeof p.text === 'string') texts.push(p.text);
    if (p.type === 'thinking' && typeof p.thinking === 'string') thinks.push(p.thinking);
  }
  return {
    text: texts.join('\n'),
    ...(thinks.length ? { thinking: thinks.join('\n') } : {})
  };
}

function classifyToolKind(toolName: string): ChatStep['kind'] {
  const n = toolName.toLowerCase();
  if (n.includes('read') || n.includes('grep') || n.includes('find') || n.includes('ls') || n.includes('search')) return 'read';
  if (n.includes('edit') || n.includes('write') || n.includes('patch') || n.includes('replace')) return 'edit';
  return 'run';
}

function summarizeToolArgs(
  toolName: string,
  args: unknown
): { label: string; detail?: string; diff?: string; filePath?: string } {
  if (!args || typeof args !== 'object') {
    return { label: toolName };
  }
  const edit = computeToolEditStats(toolName, args);
  const obj = args as Record<string, unknown>;
  const target =
    typeof obj.path === 'string'
      ? obj.path
      : typeof obj.file === 'string'
        ? obj.file
        : typeof obj.command === 'string'
          ? obj.command
          : typeof obj.pattern === 'string'
            ? obj.pattern
            : '';
  const detail = JSON.stringify(obj, null, 2).slice(0, 4000);
  return {
    label: target ? `${toolName} · ${target.slice(0, 72)}` : toolName,
    detail,
    ...(edit ? { diff: formatEditDiff(edit), filePath: edit.path } : {})
  };
}

function parseRawUsage(raw: unknown): TurnUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: number | { total?: number; input?: number; output?: number };
  };
  const input = Number(u.input ?? 0) || 0;
  const output = Number(u.output ?? 0) || 0;
  const cacheRead = Number(u.cacheRead ?? 0) || 0;
  const cacheWrite = Number(u.cacheWrite ?? 0) || 0;
  const totalTokens = Number(u.totalTokens ?? input + output + cacheRead + cacheWrite) || input + output;
  const cost =
    typeof u.cost === 'number'
      ? u.cost
      : typeof u.cost === 'object' && u.cost
        ? Number(u.cost.total ?? (u.cost.input ?? 0) + (u.cost.output ?? 0)) || 0
        : 0;
  if (input === 0 && output === 0 && totalTokens === 0) return undefined;
  return {
    input,
    output,
    ...(cacheRead > 0 ? { cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWrite } : {}),
    totalTokens,
    ...(cost > 0 ? { cost } : {})
  };
}

function parseEntryTs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return undefined;
}

function parseSessionEntries(
  entries: Array<Record<string, unknown>>,
  opts?: {
    idPrefix?: string;
    turnRanges?: Array<{ start: number; end: number }>;
    startEntryIndex?: number;
    endEntryIndex?: number;
  }
): {
  turns: ChatTurn[];
  compactionCount: number;
} {
  const turns: ChatTurn[] = [];
  let current: ChatTurn | null = null;
  let seq = 1;
  let userTurnIdx = 0;
  let compactionCount = 0;
  const prefix = opts?.idPrefix ? `${opts.idPrefix}-` : '';
  const usedIds = new Set<string>();
  const nextTurnId = (entryId: unknown): string => {
    const raw = typeof entryId === 'string' && entryId.trim() ? `t-${entryId.trim()}` : `t-${prefix}${seq++}`;
    if (!usedIds.has(raw)) {
      usedIds.add(raw);
      return raw;
    }
    const fallback = `${raw}-${seq++}`;
    usedIds.add(fallback);
    return fallback;
  };

  // Pi retains failed attempts in the raw JSONL and records their omission
  // with a later context_edit. Preserve real final errors and the raw offsets.
  const omitted = new Set<string>();
  for (const e of entries) {
    if (e.type !== 'context_edit' || typeof e.targetId !== 'string') continue;
    if (e.replacement === null) omitted.add(e.targetId);
    else omitted.delete(e.targetId);
  }
  for (const e of entries) {
    if (e.type === 'compaction') {
      compactionCount += 1;
      continue;
    }
    if (e.type !== 'message') continue;
    const msg = e.message as Record<string, unknown> | undefined;
    if (!msg) continue;
    const role = String(msg.role || '');
    if (role === 'assistant' && msg.stopReason === 'error' && typeof e.id === 'string' && omitted.has(e.id)) continue;
    const entryTs = parseEntryTs(e.timestamp) ?? parseEntryTs(msg.timestamp);
    const { text, thinking } = extractTextContent(msg.content);
    if (role === 'user') {
      const range = opts?.turnRanges?.[userTurnIdx++];
      const userEntryId = typeof e.id === 'string' && e.id.trim() ? e.id.trim() : undefined;
      current = {
        id: nextTurnId(e.id),
        ...(userEntryId ? { userEntryId } : {}),
        userText: text,
        steps: [],
        reply: '',
        stats: '',
        ...(entryTs ? { startedAt: entryTs } : {}),
        changedFiles: [],
        ...(range ? { entryStart: range.start, entryEnd: range.end } : {})
      };
      turns.push(current);
    } else if (role === 'assistant') {
      if (!current) {
        const leadStart = typeof opts?.startEntryIndex === 'number' ? opts.startEntryIndex : undefined;
        const leadEnd =
          opts?.turnRanges?.[0]?.start ??
          (typeof opts?.endEntryIndex === 'number' ? opts.endEntryIndex : undefined);
        current = {
          id: nextTurnId(e.id),
          userText: '',
          steps: [],
          reply: '',
          stats: '',
          ...(entryTs ? { startedAt: entryTs } : {}),
          changedFiles: [],
          ...(leadStart !== undefined ? { entryStart: leadStart } : {}),
          ...(leadEnd !== undefined ? { entryEnd: leadEnd } : {})
        };
        turns.push(current);
      }
      if (thinking) current.thinking = current.thinking ? `${current.thinking}\n${thinking}` : thinking;
      if (text) current.reply = current.reply ? `${current.reply}\n\n${text}` : text;

      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (!part || typeof part !== 'object') continue;
          const p = part as Record<string, unknown>;
          if (p.type === 'toolCall' || p.type === 'tool_use') {
            const toolName = String(p.name || p.toolName || 'tool');
            const rawCallId = p.id ?? p.toolCallId ?? p.callId;
            const toolCallId = typeof rawCallId === 'string' && rawCallId.trim() ? rawCallId.trim() : undefined;
            const summary = summarizeToolArgs(toolName, p.arguments ?? p.input);
            current.steps.push({
              kind: classifyToolKind(toolName),
              toolName,
              ...(toolCallId ? { toolCallId } : {}),
              text: summary.label,
              detail: summary.detail,
              ...(summary.diff ? { diff: summary.diff } : {}),
              ...(summary.filePath ? { filePath: summary.filePath } : {}),
              running: false
            });
          }
        }
      }

      if (current.startedAt && entryTs && entryTs > current.startedAt) {
        const dur = entryTs - current.startedAt;
        if (dur <= 30 * 60 * 1000) {
          current.durationMs = Math.max(100, dur);
        }
      }

      const stopReason = typeof msg.stopReason === 'string' ? msg.stopReason : '';
      const errMsg = typeof msg.errorMessage === 'string' ? msg.errorMessage : '';
      if (stopReason === 'error' && errMsg) {
        current.reply = current.reply
          ? `${current.reply}\n\n> **模型调用失败**：\`${errMsg}\``
          : `> **模型调用失败**\n>\n> \`${errMsg}\``;
        current.stats = '调用失败';
      } else {
        const parsed = parseRawUsage(msg.usage);
        if (parsed) {
          current.usage = parsed;
          if (parsed.output > 0 && current.durationMs && current.durationMs > 0) {
            current.tps = Number((parsed.output / (current.durationMs / 1000)).toFixed(1));
          }
          current.stats = `${parsed.input} in · ${parsed.output} out${current.tps ? ` · ${current.tps} tok/s` : ''}`;
        }
      }
    } else if (role === 'toolResult' && current && current.steps.length > 0) {
      const rawCallId = msg.toolCallId ?? msg.tool_use_id ?? msg.callId;
      const callId = typeof rawCallId === 'string' && rawCallId.trim() ? rawCallId.trim() : undefined;
      const rawToolName = msg.toolName ?? msg.name;
      const toolName = typeof rawToolName === 'string' && rawToolName.trim() ? rawToolName.trim() : undefined;
      const idx = findMatchingStepIndex(current.steps, callId, toolName, false);
      if (idx >= 0) {
        const targetStep = current.steps[idx]!;
        if (!targetStep.resultApplied) {
          const isErr = Boolean(msg.isError);
          const outSnippet = text.trim().slice(0, 1200);
          targetStep.isError = isErr;
          targetStep.resultApplied = true;
          if (outSnippet) {
            targetStep.detail = targetStep.detail ? `${targetStep.detail}\n\n--- 输出 ---\n${outSnippet}` : outSnippet;
          }
        }
      }
    }
  }
  for (const t of turns) {
    if (t.changedFiles.length === 0 && t.steps.length > 0) t.changedFiles = deriveChangedFilesFromSteps(t.steps);
  }
  return { turns, compactionCount };
}

function findMatchingStepIndex(
  steps: ChatStep[],
  toolCallId?: string,
  toolName?: string,
  preferRunning = true
): number {
  if (toolCallId) {
    return steps.findIndex((st) => st.toolCallId === toolCallId);
  }
  // Legacy fallback (no toolCallId): only match when target ownership is unambiguous (unique candidate)
  const unresolvedIndices: number[] = [];
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i]!;
    if (st.resultApplied) continue;
    if (preferRunning && !st.running) continue;
    if (toolName && st.toolName && st.toolName !== toolName) continue;
    unresolvedIndices.push(i);
  }
  if (unresolvedIndices.length === 1) return unresolvedIndices[0]!;
  if (preferRunning && unresolvedIndices.length === 0) {
    const anyUnresolved: number[] = [];
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i]!;
      if (st.resultApplied) continue;
      if (toolName && st.toolName && st.toolName !== toolName) continue;
      anyUnresolved.push(i);
    }
    if (anyUnresolved.length === 1) return anyUnresolved[0]!;
  }
  return -1;
}

export const platformBridge = detectPlatformBridge();
export const liveTransport = new PiGoTransport();
let connectAttemptSeq = 0;
let pairRequestSeq = 0;
let desktopEnvRequestSeq = 0;
let hydrationSeq = 0;
let hydrationTimer: ReturnType<typeof setTimeout> | undefined;

function cancelHydration() {
  // These buffers belong to a single connection. Another host can use
  // exactly the same session ID before its own hydration completes.
  earlySessionEvents.clear();
  resyncingSessions.clear();
  clearTimeout(hydrationTimer);
  activeUiHydrateTracker = null;
  hydrationSeq++;
}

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
  activeHostId: string;
  activeChatId: string | null;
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
  activeModelKey: string;
  activeThinking: string;
  defaultModelKey: string;
  titleSummaryModel: string;

  // Relay & Devices & Plugins
  relayUrl: string;
  prefillPairCode: string;
  trustedDevices: TrustedDeviceSummary[];
  hostFleetDeviceSync: boolean;
  relayFleetSyncEnabled: boolean;
  hostFleetSyncSaving: boolean;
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
  desktopHostBusy: boolean;
  desktopPiBusy: boolean;
  desktopInstallLog: string;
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
  installDesktopLocalHost: (opts?: { relayUrl?: string; packageSpec?: string }) => Promise<DesktopInstallResult | null>;
  installOrUpdateDesktopPi: (opts?: {
    packageSpec?: string;
    globalInstall?: boolean;
  }) => Promise<DesktopInstallResult | null>;
  startDesktopLocalHost: (opts?: {
    relayUrl?: string;
    port?: number;
    relaySecret?: string;
    hostName?: string;
  }) => Promise<void>;
  stopDesktopLocalHost: () => Promise<void>;
  fetchHostPiInfo: (opts?: {
    checkLatest?: boolean;
    packageName?: string;
    silent?: boolean;
  }) => Promise<PiRuntimeInfo | null>;
  updateHostPi: (packageSpec?: string) => Promise<PiUpdateResult | null>;
  connectSavedHost: (hostId: string, newRelayUrl?: string) => Promise<void>;
  pairHostWithShortCode: (params: {
    signal?: AbortSignal;
    relayUrl: string;
    code: string;
    expectedHostSignPub?: string;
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
  cycleFontSize: () => void;
  cycleMotion: () => void;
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
  clearPrefillPairCode: () => void;
  // Chat interactions
  pendingDraftRestore: { hostId: string; chatId: string; text: string; seq: number; force?: boolean; focus?: boolean } | null;
  clearPendingDraftRestore: () => void;
  sendMessageOrCommand: (text: string) => boolean;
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
  togglePinModel: (providerId: string, modelId: string) => void;
  setDefaultModel: (modelKey: string) => void;
  setTitleSummaryModel: (modelKey: string) => Promise<boolean>;
  updateProviderConfig: (
    providerId: string,
    patch: { baseUrl?: string; apiKey?: string; headers?: ProviderHeaderEntry[] }
  ) => void;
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
  }) => string;
  deleteCustomProvider: (providerId: string) => void;
  addCustomModel: (providerId: string, model: PiModelEntry) => void;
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
  ) => void;
  deleteCustomModel: (providerId: string, modelId: string) => void;
  revokeDevice: (deviceId: string) => void;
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

// A delayed reply or the next item of a batch must never use a new
// connection, even if both hosts happen to have the same session id.
function currentHostConnection(hostId: string, generation: number): boolean {
  const state = useAppStore.getState();
  return generation === hydrationSeq && state.activeHostId === hostId && state.connectedHostId === hostId &&
    liveTransport.isConnected && (!liveTransport.targetHostId || liveTransport.targetHostId === hostId);
}

let historyClock = 0;

async function loadHistory(chatId: string, kind: HistoryRequest['kind']): Promise<void> {
  const { getState, setState } = useAppStore;
  const initial = getState();
  const hostId = initial.activeHostId;
  const generation = hydrationSeq;
  if (!chatId || isPendingChatId(chatId) || !currentHostConnection(hostId, generation)) return;
  const initialHost = initial.hosts.find(h => h.id === hostId);
  const original = initialHost?.chats.find(c => c.id === chatId);
  if (!original || (kind === 'open' && original.loaded)) return;
  const pending = original.historyRequest;
  // An explicit jump supersedes an older page, otherwise share the request.
  if (pending?.generation === generation && (kind !== 'latest' || pending.kind === 'latest')) return;
  const older = kind === 'older';
  const newer = kind === 'newer';
  const opening = kind === 'open' || kind === 'resume';
  const resumeSeq = kind === 'resume' && original.loaded && !original.hasNewerTurns
    ? original.lastEventSeq : undefined;
  const beforeEntryIndex = original.oldestEntryIndex;
  const afterEntryIndex = original.newestEntryIndex;
  if (older && (!original.hasOlderTurns || beforeEntryIndex === undefined || beforeEntryIndex <= 0)) return;
  if (newer && (!original.hasNewerTurns || afterEntryIndex === undefined || afterEntryIndex < 0)) return;
  const request: HistoryRequest = { kind, generation };
  setState({
    hosts: initial.hosts.map(h => h !== initialHost ? h : {
      ...h,
      chats: h.chats.map(c => c !== original ? c : {
        ...c, historyRequest: request, historyError: undefined,
        loadingOlderTurns: older, loadingNewerTurns: newer || kind === 'latest'
      })
    })
  });

  // Check object identity as well as the connection. A rewind, deletion or
  // newer jump can invalidate this particular request on the same host.
  const current = () => {
    const chat = streamChat(getState().hosts.find(h => h.id === hostId), chatId);
    return chat?.historyRequest === request ? chat : undefined;
  };
  const finish = (chat: ChatItem, patch: Partial<ChatItem>, model?: string, thinking?: string) => {
    const state = getState();
    const active = state.activeHostId === hostId && state.activeChatId === chatId;
    setState({
      ...(active && model ? { activeModelKey: model } : {}),
      ...(active && model && thinking ? { activeThinking: thinking } : {}),
      hosts: state.hosts.map(h => {
        if (h.id !== hostId) return h;
        const chats = h.chats.map(c => c !== chat ? c : {
          ...c, ...patch, historyRequest: undefined, loadingOlderTurns: false, loadingNewerTurns: false
        });
        return {
          ...h,
          chats: currentHostConnection(hostId, generation)
            ? trimInactiveHistories(chats, state.activeChatId, state.pendingUiRequests) : chats
        };
      })
    });
  };

  try {
    const res = await liveTransport.rpc<HistorySnapshot | HistoryDelta>({
      method: 'sessions.get',
      params: {
        sessionId: chatId, tailTurns: DEFAULT_SESSION_TAIL_TURNS, maxEntries: DEFAULT_SESSION_PAGE_ENTRIES,
        compactToolResults: true,
        ...(resumeSeq && resumeSeq > 0 ? { lastSeq: resumeSeq, streamId: original.lastEventStreamId } : {}),
        ...(older ? { beforeEntryIndex } : {}),
        ...(newer ? { afterEntryIndex } : {})
      }
    });
    const requestedChat = current();
    if (!requestedChat) return;
    if (!currentHostConnection(hostId, generation)) return finish(requestedChat, {});
    if (res.mode === 'delta') {
      if (!resumeSeq || !Array.isArray(res.events)) throw new Error('宿主机未返回增量记录');
      flushPendingStreamDeltas(chatId);
      const before = current();
      if (!before) return;
      // Late replay must not append to a newer optimistic prompt, rewind a
      // live stream cursor, or clear the running state of the next request.
      if (before.turns !== original.turns || before.lastEventSeq !== original.lastEventSeq ||
          before.lastEventStreamId !== original.lastEventStreamId) return finish(before, {});
      for (const item of res.events) {
        getState().handleLiveHostEvent({
          type: 'session_event', sessionId: chatId, seq: item.seq,
          streamId: item.streamId || res.streamId, event: item.event
        });
        // A terminal event from a second client can request a new snapshot.
        if (!current()) return;
      }
      // Coalesced deltas use the sequence for deduplication. Advancing it
      // before flushing would discard the final frame of a running reply.
      flushPendingStreamDeltas(chatId);
      const resumed = current();
      if (!resumed) return;
      const seq = evaluateStreamSeq(resumed, res.maxSeq ?? 0, res.streamId);
      return finish(resumed, {
        ...(seq.accept ? seq.patch : {}),
        ...(res.running !== undefined ? { status: res.running ? 'running' : 'idle' } : {}),
        ...(res.running === false ? { awaitingRemoteTurn: undefined } : {})
      });
    }
    if (!Array.isArray(res.entries)) throw new Error('宿主机未返回会话记录');
    const start = res.startEntryIndex ?? (newer ? afterEntryIndex! : 0);
    const end = res.endEntryIndex ?? (older ? beforeEntryIndex : newer ? afterEntryIndex : undefined);
    const { turns, compactionCount } = parseSessionEntries(res.entries, {
      idPrefix: (newer ? 'n' : 'p') + start,
      turnRanges: res.turnRanges, startEntryIndex: start, endEntryIndex: end
    });
    if (!older) flushPendingStreamDeltas(chatId);
    const chat = current();
    if (!chat) return;
    if ((older && chat.oldestEntryIndex !== beforeEntryIndex) ||
        (newer && chat.newestEntryIndex !== afterEntryIndex) ||
        (kind === 'latest' && chat.turns !== original.turns) ||
        (opening && chat.turns !== original.turns && chat.turns.length <= original.turns.length)) {
      return finish(chat, {});
    }

    let patch: Partial<ChatItem>;
    if (older || newer) {
      patch = mergeHistoryPage(chat, turns, older, start, end!, res);
    } else {
      // The ordered transport can return an earlier snapshot after the user
      // already sent the next prompt. Never replace the live turn or its deltas.
      const local = chat.turns !== original.turns && chat.turns.length > original.turns.length
        ? chat.turns.slice(original.turns.length) : [];
      patch = {
        loaded: true,
        turns: local.length ? [...turns, ...local] : turns,
        hasOlderTurns: Boolean(res.hasMore && start > 0), oldestEntryIndex: start,
        hasNewerTurns: false, newestEntryIndex: undefined,
        totalTurns: (res.totalTurns ?? turns.length) + local.length,
        compactionCount: res.totalCompactions ?? compactionCount
      };
    }
    if (older || newer) {
      if (res.totalTurns !== undefined) patch.totalTurns = res.totalTurns;
      if (res.totalCompactions !== undefined) patch.compactionCount = res.totalCompactions;
    }
    const liveAdvanced = chat.lastEventSeq !== original.lastEventSeq ||
      chat.lastEventStreamId !== original.lastEventStreamId || chat.turns !== original.turns;
    if (!older && !patch.hasNewerTurns && !liveAdvanced) {
      if (res.running !== undefined) patch.status = res.running ? 'running' : 'idle';
      if (res.running === false) patch.awaitingRemoteTurn = undefined;
      const seq = evaluateStreamSeq(chat, res.maxSeq ?? 0, res.streamId);
      if (seq.accept) Object.assign(patch, seq.patch);
    }
    if (opening && !liveAdvanced && chat.modelKey === original.modelKey) {
      const resolved = res.model ? resolveModelEntry(getState().providers, res.model) : null;
      const key = resolved?.key || (res.model?.includes('/') ? res.model : undefined);
      const thinking = resolved
        ? clampThinkingLevel(resolved.model.thinkingLevels, res.thinkingLevel || getState().activeThinking)
        : res.thinkingLevel;
      const label = resolved ? formatModelWithThinking(getState().providers, resolved.key, thinking) : res.model;
      if (label) patch.model = label;
      if (key) patch.modelKey = key;
      if (thinking) patch.thinkingLevel = thinking;
      return finish(chat, patch, key, thinking);
    }
    finish(chat, patch);
  } catch (err) {
    const chat = current();
    if (!chat) return;
    const online = currentHostConnection(hostId, generation);
    const message = err instanceof Error ? err.message : String(err);
    finish(chat, online && opening ? { historyError: message, loaded: false } : {});
    if (online && !opening && getState().activeChatId === chatId) {
      getState().showToast(`加载历史失败：${message}`);
    }
  }
}

type ForkLocator = { entryId?: string; userIndexFromEnd?: number; expectedText?: string };

async function forkChat(source: ChatItem, locator: ForkLocator, targetText?: string): Promise<boolean> {
  const { getState, setState } = useAppStore;
  const hostId = getState().activeHostId;
  const generation = hydrationSeq;
  if (!currentHostConnection(hostId, generation)) return false;
  try {
    const res = await liveTransport.rpc<{
      ok?: boolean; cancelled?: boolean; sessionId?: string; workspaceId?: string; text?: string;
    }>({ method: 'sessions.fork', params: { sessionId: source.id, ...locator } });
    if (!currentHostConnection(hostId, generation)) return false;
    if (res?.cancelled) {
      getState().showToast('分叉操作已取消');
      return false;
    }
    if (res?.ok === false) throw new Error('宿主机未确认分叉');
    const id = res?.sessionId;
    if (!id || id === source.id) {
      getState().showToast('已分叉当前会话');
      return true;
    }

    let listed: { id: string; workspaceId?: string; title?: string; updatedAt?: string;
      pinned?: boolean; archived?: boolean; sizeBytes?: number } | undefined;
    try {
      const list = await liveTransport.rpc<{ sessions: Array<NonNullable<typeof listed>> }>({
        method: 'sessions.list', params: {}
      });
      listed = list.sessions.find(item => item.id === id);
    } catch { /* The fork succeeded. Fall back to the source's workspace. */ }
    if (!currentHostConnection(hostId, generation)) return false;
    const stillHere = getState().activeChatId === source.id;
    const text = res.text?.trim() ? res.text : targetText;
    setState(cur => ({
      hosts: cur.hosts.map(h => {
        if (h.id !== hostId || h.chats.some(c => c.id === id)) return h;
        const fork: ChatItem = {
          id, wsId: listed?.workspaceId || res.workspaceId || source.wsId || h.workspaces[0]?.id || '',
          group: '今天', title: listed?.title || `${source.title} (分支)`,
          status: 'idle', unread: !stillHere, model: source.model, loaded: false,
          pinned: Boolean(listed?.pinned), archived: Boolean(listed?.archived),
          updatedAt: listed?.updatedAt || new Date().toISOString(), sizeBytes: listed?.sizeBytes,
          turns: [], queuedMsg: null
        };
        return { ...h, chats: [fork, ...h.chats] };
      })
    }));
    if (stillHere) {
      getState().selectChat(id);
      if (text) {
        setState({ pendingDraftRestore: { hostId, chatId: id, text, seq: Date.now(), force: !!targetText, focus: !!targetText } });
      }
    } else if (text) {
      restoreComposerDraft(hostId, id, text);
    }
    getState().showToast(stillHere ? '已分叉并切换到新对话' : '已分叉，新对话已加入列表');
    return true;
  } catch (err) {
    if (getState().activeHostId === hostId) getState().showToast(`分叉失败：${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

function sessionOperationKey(hostId: string, chatId: string): string {
  return JSON.stringify([hydrationSeq, hostId, chatId]);
}
const pendingRewinds = new Map<string, 'waiting' | 'refreshing'>();

const aborting = new Set<string>();

async function requestSessionAbort(hostId: string, chatId: string) {
  const { getState, setState } = useAppStore;
  const generation = hydrationSeq;
  const key = sessionOperationKey(hostId, chatId);
  if (aborting.has(key) || !currentHostConnection(hostId, generation)) return;
  const before = getState().hosts.find(h => h.id === hostId)?.chats.find(c => c.id === chatId);
  const turnId = before?.turns.at(-1)?.id;
  aborting.add(key);
  try {
    const result = await liveTransport.rpc<{ ok?: boolean; aborted?: boolean }>({
      method: 'sessions.abort', params: { sessionId: chatId }
    });
    if (!currentHostConnection(hostId, generation)) return;
    if (result?.ok === false || result?.aborted === false) throw new Error('宿主机未确认中止');
    setState(state => ({
      hosts: state.hosts.map(h => h.id !== hostId ? h : {
        ...h,
        chats: h.chats.map(c => c.id !== chatId || c.turns.at(-1)?.id !== turnId ? c :
          { ...c, status: 'idle', queuedMsg: null })
      })
    }));
    if (getState().activeChatId === chatId) getState().showToast('宿主机已接收中止指令');
  } catch (err) {
    if (getState().activeHostId === hostId) {
      getState().showToast(`未能确认中止：${err instanceof Error ? err.message : String(err)}`);
    }
  } finally {
    aborting.delete(key);
  }
}

// An extension may consume a prompt without adding a user message or
// starting a model run. Only remove the optimistic turn for that request.
function finishHandledPrompt(chat: ChatItem, turnId: string): ChatItem {
  const last = chat.turns.at(-1);
  if (!last || last.id !== turnId || last.reply || last.thinking || last.streamingStart || last.steps.length) return chat;
  return {
    ...chat,
    status: 'idle', queuedMsg: null, turns: chat.turns.slice(0, -1),
    ...(chat.totalTurns !== undefined ? { totalTurns: Math.max(0, chat.totalTurns - 1) } : {})
  };
}

async function sendFollowUp(hostId: string, sessionId: string, text: string, streamingBehavior: 'steer' | 'followUp') {
  const { getState, setState } = useAppStore;
  const generation = hydrationSeq;
  if (!currentHostConnection(hostId, generation)) return;
  try {
    const result = await liveTransport.rpc<{ ok?: boolean; disposition?: string }>({
      method: 'sessions.prompt', params: { sessionId, text, streamingBehavior }
    });
    if (result?.ok === false) throw new Error('宿主机未确认发送');
    if (result?.disposition === 'handled') {
      if (!currentHostConnection(hostId, generation)) return;
      setState(s => ({
        hosts: s.hosts.map(h => h.id !== hostId ? h : {
          ...h, chats: h.chats.map(c => c.id === sessionId && c.queuedMsg === text ? { ...c, queuedMsg: null } : c)
        })
      }));
      if (getState().activeChatId === sessionId) getState().showToast('Pi 扩展已处理这条输入');
      return;
    }
    if (currentHostConnection(hostId, generation) && getState().activeChatId === sessionId) {
      getState().showToast(streamingBehavior === 'followUp' ? '已加入发送队列' : '已插话');
    }
  } catch (err) {
    const state = getState();
    const chat = state.hosts.find(h => h.id === hostId)?.chats.find(c => c.id === sessionId);
    if (!chat) return;
    if (chat.queuedMsg === text) {
      setState({ hosts: state.hosts.map(h => h.id !== hostId ? h : {
        ...h, chats: h.chats.map(c => c !== chat ? c : { ...c, queuedMsg: null })
      }) });
    }
    restoreComposerDraft(hostId, sessionId, text, true);
    if (state.activeHostId === hostId) {
      state.showToast(err instanceof DeliveryUnknownError ? err.message :
        `发送失败，消息已放回原对话输入框：${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

type SessionEdit = { title: string } | { pinned: boolean } | { archived: boolean };
const editingSessions = new Set<string>();

async function saveSessionEdit(
  hostId: string, chatId: string, patch: SessionEdit, success?: string
): Promise<boolean> {
  const { getState, setState } = useAppStore;
  const before = getState().hosts.find(h => h.id === hostId)?.chats.find(c => c.id === chatId);
  if (!before) return false;
  const generation = hydrationSeq;
  const key = JSON.stringify([generation, hostId, chatId]);
  if (editingSessions.has(key)) {
    if (success) getState().showToast('正在保存此对话，请稍后重试');
    return false;
  }
  editingSessions.add(key);
  try {
    const archived = 'archived' in patch && patch.archived;
    let changes: Partial<ChatItem> = archived ? { archived: true, pinned: false } : patch;
    if (!isPendingChatId(chatId)) {
      if (!currentHostConnection(hostId, generation)) throw new Error('当前未连接对应宿主机');
      const result = await liveTransport.rpc<{ ok?: boolean; meta?: { pinned: boolean; archived: boolean } }>(
        'title' in patch
          ? { method: 'sessions.rename', params: { sessionId: chatId, title: patch.title } }
          : { method: 'sessions.setMeta', params: { sessionId: chatId, ...patch } }
      );
      if (!currentHostConnection(hostId, generation)) return false;
      if (result?.ok === false) throw new Error('宿主机未确认保存');
      if (!('title' in patch) && result?.meta) {
        changes = { pinned: result.meta.pinned, archived: result.meta.archived };
      }
    }
    // The host also broadcasts the change. Don't overwrite newer broadcasts
    // or dismiss a new host's selection with a delayed acknowledgement.
    setState(cur => {
      const host = cur.hosts.find(h => h.id === hostId);
      const chat = host?.chats.find(c => c.id === chatId);
      if (!host || !chat) return cur;
      if ('title' in patch ? chat.title !== before.title :
        (chat.archived !== before.archived || chat.pinned !== before.pinned)) return cur;
      return {
        activeChatId: changes.archived && cur.activeHostId === hostId && cur.activeChatId === chatId ? null : cur.activeChatId,
        hosts: cur.hosts.map(h => h !== host ? h : {
          ...h, chats: h.chats.map(c => c === chat ? { ...c, ...changes } : c)
        })
      };
    });
    if (success) getState().showToast(success);
    return true;
  } catch (err) {
    if (success && getState().activeHostId === hostId) {
      getState().showToast(`保存对话失败：${err instanceof Error ? err.message : String(err)}`);
    }
    return false;
  } finally {
    editingSessions.delete(key);
  }
}

function applyDiscoveredHosts(
  curHosts: HostItem[],
  relayUrl: string,
  discovered: DiscoveredRelayHost[] | undefined,
  opts?: { activeTargetHostId?: string | null; connectedHostId?: string | null }
): { hosts: HostItem[]; newlyDiscovered: DiscoveredRelayHost[] } {
  if (!discovered || discovered.length === 0) {
    return { hosts: curHosts, newlyDiscovered: [] };
  }
  const cleanRelay = relayUrl.trim().replace(/\/+$/, '');
  const byId = new Map(curHosts.map((h) => [h.id, h]));
  const nextHosts = [...curHosts];
  const newlyDiscovered: DiscoveredRelayHost[] = [];

  for (const d of discovered) {
    if (!d?.hostId || !d?.hostSignPub) continue;
    const existing = byId.get(d.hostId);
    if (!existing) {
      const item: HostItem = {
        id: d.hostId,
        name: d.hostName || d.hostId,
        hostSignPub: d.hostSignPub,
        relayUrl: cleanRelay,
        status: 'online',
        shortStatus: '同 Relay 自动发现 · 在线',
        detail: `${d.platform ? `${d.platform} · ` : ''}同 Relay 自动发现`,
        workspaces: [],
        chats: []
      };
      const saved = savePairedHost({
        hostId: d.hostId,
        hostName: item.name,
        hostSignPub: d.hostSignPub,
        relayUrl: cleanRelay
      }, true);
      if (!saved) continue;
      nextHosts.push(item);
      byId.set(d.hostId, item);
      newlyDiscovered.push(d);
    } else {
      if ((existing.relayUrl && existing.relayUrl !== cleanRelay) ||
          (existing.hostSignPub && existing.hostSignPub !== d.hostSignPub)) continue;
      const idx = nextHosts.findIndex((h) => h.id === d.hostId);
      if (idx >= 0) {
        const isConnectingTarget =
          opts?.activeTargetHostId === d.hostId && opts?.connectedHostId !== d.hostId;
        nextHosts[idx] = {
          ...existing,
          name: d.hostName || existing.name,
          hostSignPub: d.hostSignPub || existing.hostSignPub,
          relayUrl: existing.relayUrl || cleanRelay,
          status: isConnectingTarget ? 'connecting' : 'online',
          shortStatus: isConnectingTarget
            ? '在线 · 握手中…'
            : existing.id === opts?.connectedHostId
              ? existing.shortStatus
              : '在线'
        };
      }
    }
  }
  return { hosts: nextHosts, newlyDiscovered };
}

export const useAppStore = create<AppState>((set, get) => ({
  themePref: 'light',
  accentSource: 'preset',
  preset: 'mist',
  customHue: 267,
  motionLevel: 'standard',
  chatFontSize: 'normal',
  foldCompletedSteps: true,

  leftPref: 'auto',
  leftOpenOverlay: false,
  rightOpen: true,
  rightExpanded: false,
  rightView: 'overview',
  detailTab: 'trajectory',
  overviewWidgetIds: loadStrArray(OVERVIEW_WIDGETS_KEY, DEFAULT_OVERVIEW_WIDGET_IDS),
  dismissedOverviewWidgetIds: loadStrArray(OVERVIEW_DISMISSED_KEY, []),
  leftWidth: loadNum('pigo_left_w', LAYOUT_LIMITS.leftDefault),
  rightWidth: loadNum('pigo_right_w', 0),
  resizingSide: null,
  willCollapse: false,

  settingsOpen: false,
  settingsPage: 'hub',
  selectedProviderId: null,
  selectedModelId: null,

  hosts: [],
  connectedHostId: null,
  activeHostId: '',
  activeChatId: null,
  blankWsId: '',
  sidebarWorkspaceId: null,
  sidebarFilter: 'all',
  sidebarSearch: '',
  groupByWorkspace: false,
  steerMode: 'queue',
  hostCommands: [],
  pendingDraftRestore: null,
  clearPendingDraftRestore: () => set({ pendingDraftRestore: null }),

  providers: [],
  providerWarnings: [],
  activeModelKey: '',
  activeThinking: 'high',
  defaultModelKey: '',
  titleSummaryModel: '',

  relayUrl: platformBridge.defaultRelayUrl(),
  prefillPairCode: '',
  trustedDevices: [],
  hostFleetDeviceSync: true,
  relayFleetSyncEnabled: true,
  hostFleetSyncSaving: false,
  enabledPlugins: loadEnabledPlugins(),
  magicContextConfig: null,
  piSettings: null,
  piSettingsLoading: false,
  piSettingsSaving: false,
  diskUsage: null,
  diskUsageLoading: false,
  clientUpdate: createInitialClientUpdateStatus(platformBridge.kind),
  hostUpdate: null,
  desktopEnv: null,
  desktopEnvLoading: false,
  desktopHostBusy: false,
  desktopPiBusy: false,
  desktopInstallLog: '',
  hostPiInfo: null,
  hostPiLoading: false,
  hostPiUpdating: false,
  hostPiOutput: '',

  activeSheet: null,
  mermaidModalSvg: '',
  toastText: null,
  pendingUiRequests: [],

  bootstrapConnection: async () => {
    void platformBridge.notifyAppReady?.().catch(() => {});

    // 1. Handle one-click pair link hash `#pair=<base64url>`
    if (typeof window !== 'undefined' && window.location.hash.startsWith('#pair=')) {
      const encoded = window.location.hash.slice('#pair='.length).trim();
      if (encoded) {
        try {
          const payload = JSON.parse(bytesToUtf8(base64UrlToBytes(encoded))) as Partial<PairingLinkPayload>;
          if (payload.relayUrl) {
            get().setRelayUrl(payload.relayUrl);
          }
          if (payload.code) {
            set({ prefillPairCode: payload.code.toUpperCase(), activeSheet: 'pair' });
          }
          window.history.replaceState(null, '', window.location.pathname + window.location.search);
        } catch {
          // ignore malformed hash
        }
      }
    }

    // 2. Restore saved paired hosts & auto-reconnect via Ed25519 Challenge-Response
    const saved = loadSavedHosts();
    void get().checkClientUpdate({ silent: true });
    if (platformBridge.kind === 'desktop-tauri') {
      void get().fetchDesktopEnvStatus({ checkLatest: false, silent: true });
    }
    if (saved.length === 0) return;

    const restoredHosts: HostItem[] = saved.map((h) => ({
      id: h.hostId,
      name: h.hostName,
      hostSignPub: h.hostSignPub,
      relayUrl: h.relayUrl,
      status: 'connecting',
      shortStatus: isLocalHostRoute(h.relayUrl) ? '正在直连本机…' : '正在通过 Relay 重连…',
      detail: isLocalHostRoute(h.relayUrl) ? '本机直连' : `中继 ${h.relayUrl}`,
      workspaces: [],
      chats: []
    }));

    set({
      hosts: restoredHosts,
      activeHostId: restoredHosts[0]!.id
    });

    const first = saved[0]!;
    // The desktop owns the local process. Wait for the user to start it instead
    // of opening a failing socket and backing off for up to 30 seconds.
    if (isLocalHostRoute(first.relayUrl) && platformBridge.localHostStatus) {
      const attempt = connectAttemptSeq;
      const local = await platformBridge.localHostStatus().catch(() => null);
      if (attempt !== connectAttemptSeq || get().activeHostId !== first.hostId) return;
      if (local && !local.running) {
        set(s => ({
          hosts: s.hosts.map(h => h.id === first.hostId
            ? { ...h, status: 'offline' as const, shortStatus: '等待启动本机 Host' }
            : h)
        }));
        return;
      }
    }
    await get().connectSavedHost(first.hostId);
  },

  checkClientUpdate: async (opts) => {
    const prev = get().clientUpdate;
    if (prev.phase === 'checking' || prev.phase === 'downloading' || prev.phase === 'installing') {
      return;
    }
    const activeHost = get().hosts.find((h) => h.id === get().activeHostId);
    const targetRelayUrl = relayAddress(activeHost?.relayUrl || '') || get().relayUrl || platformBridge.defaultRelayUrl();
    if (!targetRelayUrl && platformBridge.kind !== 'web') {
      if (!opts?.silent) get().showToast('请先配置自托管 Relay 地址');
      return;
    }
    const res = await runClientUpdateCheck({
      relayUrl: targetRelayUrl,
      bridge: platformBridge,
      onStatus: (patch) => {
        set((s) => ({
          clientUpdate: { ...s.clientUpdate, ...patch }
        }));
      }
    });
    if (!opts?.silent) {
      if (res.phase === 'ready') {
        get().showToast(`发现新版本 v${res.availableVersion}，点击更新图标即可生效`);
      } else if (res.phase === 'native_required') {
        get().showToast(`发现新版本 v${res.availableVersion}（需升级原生安装包）`);
      } else if (res.phase === 'error') {
        get().showToast(`检查更新失败：${res.lastError || '网络异常'}`);
      } else {
        get().showToast(`当前已是最新版本 v${res.currentVersion}`);
      }
    }
  },

  applyClientUpdate: async () => {
    const cur = get().clientUpdate;
    if (cur.phase === 'native_required') {
      if (cur.downloadUrl && typeof window !== 'undefined') {
        window.open(cur.downloadUrl, '_blank', 'noopener');
      } else {
        get().openSettings('about');
      }
      return;
    }
    if (cur.phase !== 'ready') {
      await get().checkClientUpdate({ silent: false });
      return;
    }
    try {
      await applyReadyClientUpdate({
        status: cur,
        bridge: platformBridge,
        onStatus: (patch) => {
          set((s) => ({
            clientUpdate: { ...s.clientUpdate, ...patch }
          }));
        }
      });
    } catch (err) {
      get().showToast(`安装更新失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  handleRelayUpdateSignal: (evt) => {
    const kind = platformBridge.kind;
    if (
      (evt.target === 'web' && kind === 'web') ||
      (evt.target === 'desktop' && kind === 'desktop-tauri') ||
      (evt.target === 'mobile' && kind === 'mobile-capacitor')
    ) {
      void get().checkClientUpdate({ silent: true });
    } else if (evt.target === 'host' && liveTransport.isConnected) {
      void get().fetchHostUpdateStatus();
    }
  },

  fetchHostUpdateStatus: async () => {
    if (!liveTransport.isConnected) return null;
    try {
      const status = await liveTransport.rpc<HostUpdateStatus>({ method: 'host.updateStatus' });
      set({ hostUpdate: status });
      return status;
    } catch {
      return null;
    }
  },

  checkHostUpdate: async (applyIfAvailable = false) => {
    if (!liveTransport.isConnected) {
      get().showToast('当前未连接到宿主机');
      return null;
    }
    try {
      const status = await liveTransport.rpc<HostUpdateStatus>({
        method: 'host.checkUpdate',
        params: { applyIfAvailable }
      });
      set({ hostUpdate: status });
      if (status.state === 'staged') {
        get().showToast(`宿主机新版本 v${status.stagedVersion} 已下载验签就绪`);
      } else if (status.state === 'waiting_idle') {
        get().showToast(`宿主机新版本已就绪，将在当前会话空闲后自动重启切换`);
      } else if (status.state === 'restarting') {
        get().showToast(`宿主机正在切换到新版本并重启…`);
      } else if (status.state === 'disabled') {
        get().showToast(status.lastError || '宿主机未配置离线发布签名公钥');
      } else if (status.state === 'error') {
        get().showToast(status.lastError || '检查宿主机更新失败');
      } else {
        get().showToast(`宿主机已是最新版本 v${status.currentVersion}`);
      }
      return status;
    } catch (err) {
      get().showToast(`检查宿主机更新失败：${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  },

  applyHostUpdate: async (force = false) => {
    if (!liveTransport.isConnected) {
      get().showToast('当前未连接到宿主机');
      return null;
    }
    try {
      const status = await liveTransport.rpc<HostUpdateStatus>({
        method: 'host.applyUpdate',
        params: { force }
      });
      set({ hostUpdate: status });
      if (status.state === 'restarting') {
        get().showToast(`宿主机正在切换到 v${status.stagedVersion || status.availableVersion || ''} 并重启…`);
      } else if (status.state === 'waiting_idle') {
        get().showToast('当前有运行中的 Pi 会话，空闲后将自动更新重启');
      } else if (status.lastError) {
        get().showToast(status.lastError);
      }
      return status;
    } catch (err) {
      get().showToast(`应用宿主机更新失败：${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  },

  setHostAutoUpdate: async (enabled) => {
    if (!liveTransport.isConnected) {
      get().showToast('当前未连接到宿主机');
      return;
    }
    try {
      const res = await liveTransport.rpc<{ autoUpdate?: boolean; updateStatus?: HostUpdateStatus }>({
        method: 'host.updateSettings',
        params: { autoUpdate: enabled }
      });
      if (res.updateStatus) {
        set({ hostUpdate: res.updateStatus });
      } else {
        set((s) => ({
          hostUpdate: s.hostUpdate ? { ...s.hostUpdate, autoUpdate: enabled } : s.hostUpdate
        }));
      }
      get().showToast(enabled ? '已开启宿主机空闲自动更新' : '已关闭宿主机自动更新');
    } catch (err) {
      get().showToast(`保存自动更新设置失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  fetchDesktopEnvStatus: async (opts) => {
    if (!platformBridge.getDesktopEnvStatus) return null;
    const seq = ++desktopEnvRequestSeq;
    set({ desktopEnvLoading: true });
    try {
      const status = await platformBridge.getDesktopEnvStatus({
        checkLatest: Boolean(opts?.checkLatest),
        piPackage: opts?.piPackage
      });
      if (seq !== desktopEnvRequestSeq) return null;
      set({ desktopEnv: status, desktopEnvLoading: false });
      if (!opts?.silent && opts?.checkLatest) {
        if (status.piUpdateAvailable && status.piLatestVersion) {
          get().showToast(`发现 Pi 内核新版本 v${status.piLatestVersion}`);
        } else if (status.piInstalled && status.piLatestVersion && status.piVersion) {
          get().showToast(`本机 Pi 内核已是最新 (v${status.piVersion})`);
        } else if (status.piInstalled) {
          get().showToast('已找到本机 Pi，但无法确认最新版本');
        }
      }
      return status;
    } catch (err) {
      if (seq !== desktopEnvRequestSeq) return null;
      set({ desktopEnvLoading: false });
      if (!opts?.silent) {
        get().showToast(`检测本机环境失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return null;
    }
  },

  installDesktopLocalHost: async (opts) => {
    if (!platformBridge.installLocalHost) {
      get().showToast('仅桌面端支持安装本机 Host');
      return null;
    }
    set({ desktopHostBusy: true });
    try {
      const targetRelay = relayAddress(opts?.relayUrl || '');
      if (opts?.relayUrl?.trim() && !targetRelay) throw new Error('请输入有效的 Relay 地址');
      const res = await platformBridge.installLocalHost({
        relayUrl: targetRelay || undefined,
        packageSpec: opts?.packageSpec?.trim() || undefined
      });
      set({ desktopHostBusy: false, desktopInstallLog: res.output || res.error || '' });
      if (res.ok) {
        get().showToast(`本机 Host 安装成功${res.version ? ` (v${res.version})` : ''}`);
        await get().fetchDesktopEnvStatus({ checkLatest: false, silent: true });
      } else {
        get().showToast(res.error || '安装本机 Host 失败');
      }
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ desktopHostBusy: false, desktopInstallLog: msg });
      get().showToast(`安装本机 Host 失败：${msg}`);
      return null;
    }
  },

  installOrUpdateDesktopPi: async (opts) => {
    if (!platformBridge.installOrUpdateLocalPi) {
      get().showToast('仅桌面端支持安装本机 Pi 内核');
      return null;
    }
    set({ desktopPiBusy: true });
    try {
      const res = await platformBridge.installOrUpdateLocalPi({
        packageSpec: opts?.packageSpec?.trim() || undefined,
        globalInstall: Boolean(opts?.globalInstall)
      });
      set({ desktopPiBusy: false, desktopInstallLog: res.output || res.error || '' });
      if (res.ok) {
        get().showToast(`Pi 内核已就绪${res.version ? ` (v${res.version})` : ''}`);
        await get().fetchDesktopEnvStatus({
          checkLatest: true,
          piPackage: opts?.packageSpec?.trim() || undefined,
          silent: true
        });
      } else {
        get().showToast(res.error || '安装/更新 Pi 内核失败');
      }
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ desktopPiBusy: false, desktopInstallLog: msg });
      get().showToast(`安装/更新 Pi 内核失败：${msg}`);
      return null;
    }
  },

  startDesktopLocalHost: async (opts) => {
    if (!platformBridge.startLocalHost) {
      get().showToast('仅桌面端支持启动本机 Host');
      return;
    }
    set({ desktopHostBusy: true });
    try {
      const relay = relayAddress(opts?.relayUrl || '');
      if (opts?.relayUrl?.trim() && !relay) throw new Error('请输入有效的 Relay 地址');
      if (opts?.relaySecret && !relay) throw new Error('请同时填写本机 Host 连接的 Relay 地址');
      const st = await platformBridge.startLocalHost(relay || undefined, opts?.port, {
        relaySecret: opts?.relaySecret,
        hostName: opts?.hostName
      });
      set({ desktopHostBusy: false });
      get().showToast(st.running ? `本机 Host 已启动 (${st.directUrl || '7788'})` : '本机 Host 未能启动');
      const current = get();
      const active = current.hosts.find(h => h.id === current.activeHostId);
      const port = localHostPort(active?.relayUrl || '');
      if (active && port && st.running && st.directUrl === `http://127.0.0.1:${port}` &&
          liveTransport.state === 'disconnected' &&
          (!liveTransport.activeRelayUrl || liveTransport.activeRelayUrl === active.relayUrl)) {
        await current.connectSavedHost(active.id);
      }
      await get().fetchDesktopEnvStatus({ checkLatest: false, silent: true });
    } catch (err) {
      set({ desktopHostBusy: false });
      get().showToast(`启动本机 Host 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  stopDesktopLocalHost: async () => {
    if (!platformBridge.stopLocalHost) return;
    set({ desktopHostBusy: true });
    try {
      const route = liveTransport.activeRelayUrl;
      const port = localHostPort(route);
      const managedUrl = get().desktopEnv?.hostDirectUrl;
      await platformBridge.stopLocalHost();
      if (port && (!managedUrl || managedUrl === `http://127.0.0.1:${port}`) && liveTransport.activeRelayUrl === route) {
        liveTransport.disconnect('本机 Host 已停止');
      }
      set({ desktopHostBusy: false });
      get().showToast('已停止本机 Host');
      await get().fetchDesktopEnvStatus({ checkLatest: false, silent: true });
    } catch (err) {
      set({ desktopHostBusy: false });
      get().showToast(`停止本机 Host 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  fetchHostPiInfo: async (opts) => {
    if (!liveTransport.isConnected) return null;
    set({ hostPiLoading: true });
    try {
      const info = await liveTransport.rpc<PiRuntimeInfo>(
        {
          method: 'host.piInfo',
          params: {
            checkLatest: Boolean(opts?.checkLatest),
            ...(opts?.packageName ? { packageName: opts.packageName } : {})
          }
        },
        { timeoutMs: 25_000 }
      );
      set({ hostPiInfo: info, hostPiLoading: false });
      if (!opts?.silent && opts?.checkLatest) {
        if (info.error) {
          get().showToast(info.error);
        } else if (info.updateAvailable && info.latestVersion) {
          get().showToast(`宿主机 Pi 内核发现新版 v${info.latestVersion}`);
        } else {
          get().showToast(`宿主机 Pi 内核已是最新${info.currentVersion ? ` (v${info.currentVersion})` : ''}`);
        }
      }
      return info;
    } catch (err) {
      set({ hostPiLoading: false });
      if (!opts?.silent) {
        get().showToast(`读取宿主机 Pi 版本失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return null;
    }
  },

  updateHostPi: async (packageSpec) => {
    if (!liveTransport.isConnected) {
      get().showToast('当前未连接到宿主机');
      return null;
    }
    set({ hostPiUpdating: true });
    try {
      const res = await liveTransport.rpc<PiUpdateResult>(
        {
          method: 'host.updatePi',
          params: { ...(packageSpec?.trim() ? { packageSpec: packageSpec.trim() } : {}) }
        },
        { timeoutMs: 185_000 }
      );
      set({ hostPiUpdating: false, hostPiOutput: res.output || res.error || '' });
      if (res.ok) {
        get().showToast(`宿主机 Pi 内核已更新至 v${res.currentVersion || '最新'}，新会话将自动生效`);
        await get().fetchHostPiInfo({
          checkLatest: true,
          packageName: packageSpec?.trim() || undefined,
          silent: true
        });
      } else {
        get().showToast(res.error || '更新宿主机 Pi 内核失败');
      }
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ hostPiUpdating: false, hostPiOutput: msg });
      get().showToast(`更新宿主机 Pi 内核失败：${msg}`);
      return null;
    }
  },

  connectSavedHost: async (hostId, newRelayUrl) => {
    const savedList = loadSavedHosts();
    const target = savedList.find((h) => h.hostId === hostId);
    if (!target) return;

    cancelHydration();
    const attemptId = ++connectAttemptSeq;
    const identity = await platformBridge.getOrCreateIdentity();
    if (attemptId !== connectAttemptSeq) return;

    const relay = newRelayUrl || target.relayUrl || get().relayUrl;
    set((s) => ({
      connectedHostId: null,
      pendingUiRequests: [],
      hosts: s.hosts.map((h) =>
        h.id === hostId ? { ...h, status: 'connecting', shortStatus: isLocalHostRoute(relay) ? '正在直连本机…' : '正在通过 Relay 重连…' } : h
      )
    }));

    await liveTransport.connectTrustedViaRelay({
      relayUrl: relay,
      hostId: target.hostId,
      expectedHostSignPub: target.hostSignPub,
      identity,
      watchedHostIds: savedList.filter(h => h.hostId === hostId || h.relayUrl === relay).map(h => h.hostId),
      callbacks: {
        onPresence: (onlineHostIds, discoveredHosts) => {
          if (attemptId !== connectAttemptSeq) return;
          const activeRelay = (liveTransport.activeRelayUrl || relay).trim().replace(/\/+$/, '');
          let newlyDiscovered: DiscoveredRelayHost[] = [];
          set((s) => {
            const mapped = s.hosts.map((h) => {
              if (h.relayUrl && h.relayUrl !== activeRelay && h.id !== hostId) return h;
              if (!onlineHostIds.includes(h.id)) {
                return { ...h, status: 'offline' as const, shortStatus: '宿主机当前离线' };
              }
              return h.id === hostId
                ? { ...h, status: 'connecting' as const, shortStatus: '在线 · 握手中…' }
                : { ...h, status: 'online' as const, shortStatus: '在线' };
            });
            const merged = applyDiscoveredHosts(mapped, activeRelay, discoveredHosts, {
              activeTargetHostId: hostId,
              connectedHostId: s.connectedHostId
            });
            newlyDiscovered = merged.newlyDiscovered;
            return { hosts: merged.hosts };
          });
          if (newlyDiscovered.length === 1) {
            get().showToast(`已自动发现同 Relay 主机「${newlyDiscovered[0]!.hostName}」`);
          } else if (newlyDiscovered.length > 1) {
            get().showToast(`已自动发现 ${newlyDiscovered.length} 台同 Relay 主机`);
          }
        },
        onHostPresence: (hid, online, discoveredHost) => {
          if (attemptId !== connectAttemptSeq) return;
          const activeRelay = (liveTransport.activeRelayUrl || relay).trim().replace(/\/+$/, '');
          let newlyDiscovered: DiscoveredRelayHost[] = [];
          set((s) => {
            const baseHosts = s.hosts.map((h) => {
              if (h.id !== hid || (h.relayUrl && h.relayUrl !== activeRelay && h.id !== hostId)) return h;
              if (!online) return { ...h, status: 'offline' as const, shortStatus: '已离线' };
              if (hid === hostId && s.connectedHostId !== hid) {
                return { ...h, status: 'connecting' as const, shortStatus: '在线 · 握手中…' };
              }
              return { ...h, status: 'online' as const, shortStatus: '在线' };
            });
            const merged =
              online && discoveredHost
                ? applyDiscoveredHosts(baseHosts, activeRelay, [discoveredHost], {
                    activeTargetHostId: hostId,
                    connectedHostId: s.connectedHostId
                  })
                : { hosts: baseHosts, newlyDiscovered: [] };
            newlyDiscovered = merged.newlyDiscovered;
            return {
              connectedHostId: !online && s.connectedHostId === hid ? null : s.connectedHostId,
              ...(!online && s.connectedHostId === hid ? { pendingUiRequests: [] } : {}),
              hosts: merged.hosts
            };
          });
          if (newlyDiscovered.length > 0) {
            get().showToast(`已自动发现同 Relay 主机「${newlyDiscovered[0]!.hostName}」`);
          }
        },
        onRelayUpdate: (evt) => {
          if (attemptId !== connectAttemptSeq) return;
          get().handleRelayUpdateSignal(evt);
        },
        onConnected: (hid) => {
          if (attemptId !== connectAttemptSeq) return;
          void get().hydrateFromLiveHost(hid, { attemptId, relayUrl: relay });
        },
        onDisconnected: (reason) => {
          if (attemptId !== connectAttemptSeq) return;
          cancelHydration();
          set((s) => ({
            connectedHostId: s.connectedHostId === hostId ? null : s.connectedHostId,
            pendingUiRequests: [],
            hosts: s.hosts.map((h) =>
              h.id === hostId ? { ...h, status: 'offline', shortStatus: reason || '连接已断开' } : h
            )
          }));
        },
        onEvent: (msg) => {
          if (attemptId !== connectAttemptSeq) return;
          get().handleLiveHostEvent(msg);
        },
        onError: (msg) => {
          if (attemptId !== connectAttemptSeq) return;
          set((s) => ({
            connectedHostId: s.connectedHostId === hostId ? null : s.connectedHostId,
            pendingUiRequests: [],
            hosts: s.hosts.map((h) =>
              h.id === hostId ? { ...h, status: 'offline', shortStatus: msg } : h
            )
          }));
          get().showToast(msg);
        }
      }
    });
  },

  pairHostWithShortCode: async (params) => {
    // Reject invalid input before disconnecting the currently active Host.
    const usedRelayUrl = isLocalHostRoute(params.relayUrl) ? params.relayUrl : relayAddress(params.relayUrl);
    if (!usedRelayUrl) throw new Error('请输入有效的 Relay 地址，例如 https://pi.example.com');
    try {
      normalizeShortCode(params.code);
    } catch {
      throw new Error('请输入有效的 8 位配对码');
    }
    // Keep the working host (including its event handlers) until we have
    // an identity. Closing a sheet or selecting a host can supersede this read.
    if (params.signal?.aborted) return;
    const previousAttempt = connectAttemptSeq;
    const ticket = ++pairRequestSeq;
    const identity = await platformBridge.getOrCreateIdentity();
    if (ticket !== pairRequestSeq || previousAttempt !== connectAttemptSeq || params.signal?.aborted) return;

    const previousHostId = get().connectedHostId;
    const savedList = loadSavedHosts();
    cancelHydration();
    const attemptId = ++connectAttemptSeq;
    set({ connectedHostId: null, pendingUiRequests: [] });
    let pairedHostId: string | null = null;
    const cancel = () => finishPair();
    const finishPair = (message?: string) => {
      params.signal?.removeEventListener('abort', cancel);
      if (attemptId !== connectAttemptSeq || pairedHostId) return;
      // A single failed socket can report both onDisconnected and onError.
      ++connectAttemptSeq;
      liveTransport.disconnect('配对已结束', { notify: false });
      if (previousHostId && get().activeHostId === previousHostId && savedList.some(h => h.hostId === previousHostId)) {
        void get().connectSavedHost(previousHostId).catch(() => get().showToast('恢复原主机连接失败，请重新连接'));
      }
      if (message) params.onError?.(message);
    };
    params.signal?.addEventListener('abort', cancel, { once: true });

    await liveTransport.pairViaShortCode({
      relayUrl: usedRelayUrl,
      code: params.code,
      expectedHostSignPub: params.expectedHostSignPub,
      identity,
      deviceName: platformBridge.deviceName,
      platform: platformBridge.kind,
      watchedHostIds: savedList.filter(h => h.relayUrl === usedRelayUrl).map(h => h.hostId),
      callbacks: {
        onSasReady: (sas, hid) => {
          if (attemptId !== connectAttemptSeq) return;
          params.onSasReady?.(sas, hid);
        },
        onPresence: (onlineHostIds, discoveredHosts) => {
          if (attemptId !== connectAttemptSeq) return;
          const targetId = pairedHostId;
          let newlyDiscovered: DiscoveredRelayHost[] = [];
          set((s) => {
            const mapped = s.hosts.map((h) => {
              if (h.relayUrl && h.relayUrl !== usedRelayUrl && h.id !== targetId) return h;
              if (!onlineHostIds.includes(h.id)) {
                return { ...h, status: 'offline' as const, shortStatus: '宿主机当前离线' };
              }
              if (targetId && h.id === targetId && s.connectedHostId !== targetId) {
                return { ...h, status: 'connecting' as const, shortStatus: '在线 · 握手中…' };
              }
              return { ...h, status: 'online' as const, shortStatus: '在线' };
            });
            const merged = applyDiscoveredHosts(mapped, usedRelayUrl, discoveredHosts, {
              activeTargetHostId: targetId,
              connectedHostId: s.connectedHostId
            });
            newlyDiscovered = merged.newlyDiscovered.filter((d) => d.hostId !== targetId);
            return { hosts: merged.hosts };
          });
          if (newlyDiscovered.length === 1) {
            get().showToast(`已自动发现同 Relay 主机「${newlyDiscovered[0]!.hostName}」`);
          } else if (newlyDiscovered.length > 1) {
            get().showToast(`已自动发现 ${newlyDiscovered.length} 台同 Relay 主机`);
          }
        },
        onHostPresence: (hid, online, discoveredHost) => {
          if (attemptId !== connectAttemptSeq) return;
          const targetId = pairedHostId;
          let newlyDiscovered: DiscoveredRelayHost[] = [];
          set((s) => {
            const baseHosts = s.hosts.map((h) => {
              if (h.id !== hid || (h.relayUrl && h.relayUrl !== usedRelayUrl && h.id !== targetId)) return h;
              if (!online) return { ...h, status: 'offline' as const, shortStatus: '已离线' };
              if (targetId && hid === targetId && s.connectedHostId !== hid) {
                return { ...h, status: 'connecting' as const, shortStatus: '在线 · 握手中…' };
              }
              return { ...h, status: 'online' as const, shortStatus: '在线' };
            });
            const merged =
              online && discoveredHost
                ? applyDiscoveredHosts(baseHosts, usedRelayUrl, [discoveredHost], {
                    activeTargetHostId: targetId,
                    connectedHostId: s.connectedHostId
                  })
                : { hosts: baseHosts, newlyDiscovered: [] };
            newlyDiscovered = merged.newlyDiscovered.filter((d) => d.hostId !== targetId);
            return {
              connectedHostId: !online && s.connectedHostId === hid ? null : s.connectedHostId,
              ...(!online && s.connectedHostId === hid ? { pendingUiRequests: [] } : {}),
              hosts: merged.hosts
            };
          });
          if (newlyDiscovered.length > 0) {
            get().showToast(`已自动发现同 Relay 主机「${newlyDiscovered[0]!.hostName}」`);
          }
        },
        onRelayUpdate: (evt) => {
          if (attemptId !== connectAttemptSeq) return;
          get().handleRelayUpdateSignal(evt);
        },
        onConnected: (hid, hostSignPub) => {
          if (attemptId !== connectAttemptSeq) return;
          const isFirstConnect = pairedHostId === null;
          pairedHostId = hid;
          if (isFirstConnect) {
            params.signal?.removeEventListener('abort', cancel);
            // A trusted pairing must survive even if an unrelated initial read fails.
            const name = savedList.find(h => h.hostId === hid)?.hostName ?? hid;
            if (!hostSignPub || !savePairedHost({ hostId: hid, hostName: name, hostSignPub, relayUrl: usedRelayUrl })) {
              get().showToast('设备已连接，但本地绑定保存失败，请检查浏览器存储');
            }
            params.onPaired?.(hid);
          }
          void get().hydrateFromLiveHost(hid, { attemptId, relayUrl: usedRelayUrl });
        },
        onDisconnected: (reason, intentional) => {
          if (attemptId !== connectAttemptSeq) return;
          const targetId = pairedHostId;
          if (!targetId) {
            finishPair(intentional ? undefined : reason || '配对连接已断开');
            return;
          }
          cancelHydration();
          set((s) => ({
            connectedHostId: s.connectedHostId === targetId ? null : s.connectedHostId,
            pendingUiRequests: [],
            hosts: s.hosts.map((h) =>
              h.id === targetId ? { ...h, status: 'offline', shortStatus: reason || '连接已断开' } : h
            )
          }));
        },
        onEvent: (msg) => {
          if (attemptId !== connectAttemptSeq) return;
          get().handleLiveHostEvent(msg);
        },
        onError: (msg) => {
          if (attemptId !== connectAttemptSeq) return;
          const targetId = pairedHostId;
          if (!targetId) {
            finishPair(msg || '连接中继失败，请检查网络后重试');
            return;
          }
          set((s) => ({
            connectedHostId: s.connectedHostId === targetId ? null : s.connectedHostId,
            pendingUiRequests: [],
            hosts: s.hosts.map((h) =>
              h.id === targetId ? { ...h, status: 'offline', shortStatus: msg } : h
            )
          }));
          get().showToast(msg);
        }
      }
    }).catch(err => finishPair(err instanceof Error ? err.message : '连接失败，请重试'));
  },

  respondExtensionUi: async (request, response) => {
    const { pendingUiRequests, activeHostId } = get();
    // Independent Pi processes may reuse a request ID. Old callers can
    // still pass the ID alone if it unambiguously identifies one dialog.
    const matches = pendingUiRequests.filter(r =>
      typeof request === 'string' ? r.requestId === request : r === request
    );
    const req = matches[0];
    if (matches.length !== 1 || !req || req.sending) return;
    const generation = hydrationSeq;
    if (!currentHostConnection(activeHostId, generation)) {
      get().showToast('连接已断开，请重连后确认扩展请求');
      return;
    }

    const sending = { ...req, sending: true };
    set({ pendingUiRequests: pendingUiRequests.map(r => r === req ? sending : r) });
    const current = () => currentHostConnection(activeHostId, generation) && get().pendingUiRequests.includes(sending);
    const finish = () => {
      if (current()) set(s => ({ pendingUiRequests: s.pendingUiRequests.filter(r => r !== sending) }));
    };
    try {
      const result = await liveTransport.rpc<{ handled: boolean; alreadyResolved?: boolean }>({
        method: 'extensionUi.respond',
        params: {
          sessionId: req.sessionId,
          requestId: req.requestId,
          ...(response.value !== undefined ? { value: response.value } : {}),
          ...(response.confirmed !== undefined ? { confirmed: response.confirmed } : {}),
          cancelled: Boolean(response.cancelled)
        }
      });
      if (!result?.handled && !result?.alreadyResolved) throw new Error('未收到扩展确认');
      finish();
    } catch (err) {
      if (!current()) return;
      // An ACK can be lost after confirmation. Check the Host without
      // replaying the answer or dismissing a newer instance of the dialog.
      if (err instanceof DeliveryUnknownError) {
        const list = await liveTransport.rpc<{ requests: ExtensionUiRequestItem[] }>({
          method: 'extensionUi.list', params: { sessionId: req.sessionId }
        }, { timeoutMs: 4000 }).catch(() => null);
        if (!current()) return;
        if (Array.isArray(list?.requests) && !list.requests.some(r =>
          r.sessionId === req.sessionId && r.requestId === req.requestId
        )) {
          finish();
          return;
        }
      }
      set(s => ({ pendingUiRequests: s.pendingUiRequests.map(r => r === sending ? req : r) }));
      get().showToast(`扩展回复未确认，请核对后重试：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  showToast(msg) {
    set({ toastText: msg });
    setTimeout(() => {
      if (get().toastText === msg) set({ toastText: null });
    }, 2600);
  },

  setThemePref: (themePref) => set({ themePref }),
  setPreset: (preset) => set({ accentSource: 'preset', preset }),
  setCustomHue: (customHue) => set({ accentSource: 'custom', customHue }),
  cycleFontSize: () => {
    const order: Array<'compact' | 'normal' | 'large'> = ['compact', 'normal', 'large'];
    const cur = get().chatFontSize;
    set({ chatFontSize: order[(order.indexOf(cur) + 1) % order.length]! });
  },
  cycleMotion: () => {
    const order: Array<'standard' | 'lively' | 'reduced'> = ['standard', 'lively', 'reduced'];
    const cur = get().motionLevel;
    set({ motionLevel: order[(order.indexOf(cur) + 1) % order.length]! });
  },
  toggleFoldSteps: () => set((s) => ({ foldCompletedSteps: !s.foldCompletedSteps })),

  setLeftPref: (leftPref) => set({ leftPref }),
  setLeftOpenOverlay: (leftOpenOverlay) => set({ leftOpenOverlay }),
  setRightOpen: (rightOpen) => set({ rightOpen }),
  setRightExpanded: (rightExpanded) => set({ rightExpanded }),
  setRightView: (rightView) => set({ rightView, ...(rightView === 'overview' ? { rightExpanded: false } : {}) }),
  setDetailTab: (detailTab) => set({ detailTab }),
  toggleOverviewWidget: (widgetId, currentActiveIds) => {
    const s = get();
    const isEnabled = currentActiveIds.includes(widgetId);
    const nextIds = isEnabled
      ? currentActiveIds.filter((id) => id !== widgetId)
      : [...currentActiveIds, widgetId];
    const nextDismissed = isEnabled
      ? [...new Set([...s.dismissedOverviewWidgetIds, widgetId])]
      : s.dismissedOverviewWidgetIds.filter((id) => id !== widgetId);
    saveStrArray(OVERVIEW_WIDGETS_KEY, nextIds);
    saveStrArray(OVERVIEW_DISMISSED_KEY, nextDismissed);
    set({ overviewWidgetIds: nextIds, dismissedOverviewWidgetIds: nextDismissed });
  },
  moveOverviewWidget: (widgetId, dir, currentActiveIds) => {
    const idx = currentActiveIds.indexOf(widgetId);
    const target = idx + dir;
    if (idx < 0 || target < 0 || target >= currentActiveIds.length) return;
    const nextIds = [...currentActiveIds];
    const [item] = nextIds.splice(idx, 1);
    nextIds.splice(target, 0, item!);
    saveStrArray(OVERVIEW_WIDGETS_KEY, nextIds);
    set({ overviewWidgetIds: nextIds });
  },
  reorderOverviewWidget: (widgetId, toIndex, currentActiveIds) => {
    const fromIndex = currentActiveIds.indexOf(widgetId);
    const clampedTo = Math.max(0, Math.min(currentActiveIds.length - 1, toIndex));
    if (fromIndex < 0 || fromIndex === clampedTo) return;
    const nextIds = [...currentActiveIds];
    const [item] = nextIds.splice(fromIndex, 1);
    nextIds.splice(clampedTo, 0, item!);
    saveStrArray(OVERVIEW_WIDGETS_KEY, nextIds);
    set({ overviewWidgetIds: nextIds });
  },
  resetOverviewWidgets: () => {
    try {
      localStorage.removeItem(OVERVIEW_WIDGETS_KEY);
      localStorage.removeItem(OVERVIEW_DISMISSED_KEY);
    } catch {}
    set({
      overviewWidgetIds: [...DEFAULT_OVERVIEW_WIDGET_IDS],
      dismissedOverviewWidgetIds: []
    });
    get().showToast('已恢复默认概览组件');
  },
  setLeftWidth: (w, persist) => {
    set({ leftWidth: Math.round(w) });
    if (persist) {
      try {
        localStorage.setItem('pigo_left_w', String(Math.round(w)));
      } catch {}
    }
  },
  setRightWidth: (w, persist) => {
    set({ rightWidth: Math.round(w) });
    if (persist) {
      try {
        if (w <= 0) localStorage.removeItem('pigo_right_w');
        else localStorage.setItem('pigo_right_w', String(Math.round(w)));
      } catch {}
    }
  },
  setResizing: (resizingSide, willCollapse = false) => set({ resizingSide, willCollapse }),
  resetLayoutWidths: () => {
    try {
      localStorage.removeItem('pigo_left_w');
      localStorage.removeItem('pigo_right_w');
    } catch {}
    set({ leftWidth: LAYOUT_LIMITS.leftDefault, rightWidth: 0 });
    get().showToast('已恢复 DSH 默认侧栏宽度');
  },

  openSettings: (page = 'hub', providerId, modelId) =>
    set((s) => ({
      settingsOpen: true,
      settingsPage: page,
      selectedProviderId: providerId !== undefined ? providerId : s.selectedProviderId,
      selectedModelId: modelId !== undefined ? modelId : s.selectedModelId,
      leftOpenOverlay: false,
      activeSheet: null
    })),
  closeSettings: () => set({ settingsOpen: false }),
  setSettingsPage: (settingsPage, providerId, modelId) =>
    set((s) => ({
      settingsPage,
      selectedProviderId: providerId !== undefined ? providerId : s.selectedProviderId,
      selectedModelId: modelId !== undefined ? modelId : s.selectedModelId
    })),

  selectHost: (activeHostId) => {
    const s = get();
    const h = s.hosts.find((x) => x.id === activeHostId);
    if (!h) return;
    set({
      activeHostId,
      connectedHostId: null,
      activeChatId: s.activeHostId === activeHostId ? s.activeChatId : h.chats[0]?.id ?? null,
      blankWsId: h.workspaces[0]?.id ?? '',
      sidebarWorkspaceId: null,
      leftOpenOverlay: false,
      ...(s.activeHostId !== activeHostId ? { pendingUiRequests: [], piSettings: null } : {})
    });
    // Explicit re-selection must also recover a half-open socket.
    void s.connectSavedHost(activeHostId);
  },

  selectChat: (activeChatId) => {
    const s = get();
    const activeHost = s.hosts.find((h) => h.id === s.activeHostId);
    const targetChat = activeChatId ? activeHost?.chats.find((c) => c.id === activeChatId) : undefined;
    let nextModelKey = s.activeModelKey;
    let nextThinking = s.activeThinking;
    if (!activeChatId) {
      nextModelKey = s.defaultModelKey || s.activeModelKey;
      const defEntry = resolveModelEntry(s.providers, nextModelKey);
      if (defEntry) {
        nextModelKey = defEntry.key;
        nextThinking = clampThinkingLevel(defEntry.model.thinkingLevels, s.activeThinking);
      }
    } else if (targetChat?.modelKey) {
      const chatEntry = resolveModelEntry(s.providers, targetChat.modelKey);
      nextModelKey = chatEntry?.key || targetChat.modelKey;
      nextThinking = chatEntry
        ? clampThinkingLevel(chatEntry.model.thinkingLevels, targetChat.thinkingLevel || s.activeThinking)
        : targetChat.thinkingLevel || s.activeThinking;
    }

    const canReload = currentHostConnection(s.activeHostId, hydrationSeq);
    const access = ++historyClock;
    set({
      activeChatId,
      activeModelKey: nextModelKey,
      activeThinking: nextThinking,
      settingsOpen: false,
      leftOpenOverlay: false,
      hosts: s.hosts.map(h => {
        if (h !== activeHost) return h;
        const chats = h.chats.map(c => {
          if (c === targetChat) return { ...c, historyAccess: access, unread: false };
          if (c.id === s.activeChatId && !c.historyAccess) return { ...c, historyAccess: access - 1 };
          return c;
        });
        return { ...h, chats: canReload ? trimInactiveHistories(chats, activeChatId, s.pendingUiRequests) : chats };
      })
    });
    if (activeChatId && !targetChat?.loaded) void loadHistory(activeChatId, 'open');
  },

  startNewChatInWorkspace: (wsId) => {
    const s = get();
    const host = s.hosts.find((h) => h.id === s.activeHostId);
    const candidate = wsId || s.sidebarWorkspaceId || s.blankWsId || host?.workspaces[0]?.id || '';
    const validWsId =
      candidate && host?.workspaces.some((w) => w.id === candidate)
        ? candidate
        : host?.workspaces[0]?.id ?? '';
    const nextModelKey = s.defaultModelKey || s.activeModelKey;
    const defEntry = resolveModelEntry(s.providers, nextModelKey);
    const nextThinking = defEntry
      ? clampThinkingLevel(defEntry.model.thinkingLevels, s.activeThinking)
      : s.activeThinking;
    set({
      activeChatId: null,
      blankWsId: validWsId,
      activeModelKey: defEntry?.key || nextModelKey,
      activeThinking: nextThinking,
      settingsOpen: false,
      leftOpenOverlay: false,
      activeSheet: null
    });
  },

  loadOlderTurns: chatId => loadHistory(chatId, 'older'),
  loadNewerTurns: chatId => loadHistory(chatId, 'newer'),
  jumpToLatestTurns: chatId => loadHistory(chatId, 'latest'),

  setBlankWsId: (blankWsId) => set({ blankWsId }),
  setSidebarWorkspaceId: (sidebarWorkspaceId) =>
    set((s) => ({
      sidebarWorkspaceId,
      ...(sidebarWorkspaceId ? { blankWsId: sidebarWorkspaceId } : {})
    })),
  setSidebarFilter: (sidebarFilter) => set({ sidebarFilter }),
  setSidebarSearch: (sidebarSearch) => set({ sidebarSearch }),
  toggleGroupByWorkspace: () => set((s) => ({ groupByWorkspace: !s.groupByWorkspace })),
  toggleSteerMode: () => set((s) => ({ steerMode: s.steerMode === 'steer' ? 'queue' : 'steer' })),
  setActiveSheet: (activeSheet, svg) =>
    set((s) => ({ activeSheet, mermaidModalSvg: svg !== undefined ? svg : s.mermaidModalSvg })),
  setRelayUrl: (relayUrl) => {
    const clean = relayAddress(relayUrl);
    if (!clean && relayUrl.trim()) return;
    try {
      localStorage.setItem('pigo_relay_url', clean);
    } catch {}
    set({ relayUrl: clean });
  },
  clearPrefillPairCode: () => set({ prefillPairCode: '' }),

  sendMessageOrCommand: (rawText) => {
    const text = rawText.trim();
    if (!text) return false;
    const s = get();

    if (!s.connectedHostId || !currentHostConnection(s.activeHostId, hydrationSeq)) {
      s.showToast('请先配对并连接到宿主机');
      set({ activeSheet: 'pair' });
      return false;
    }

    const generation = hydrationSeq;
    if (s.activeChatId && pendingRewinds.has(sessionOperationKey(s.activeHostId, s.activeChatId))) {
      s.showToast('对话正在撤回，请稍后再发');
      return false;
    }

    // 3-way slash dispatch (§5.5)
    if (text.startsWith('/')) {
      const [cmd, ...rest] = text.split(/\s+/);
      const arg = rest.join(' ').trim();
      if (cmd === '/new') {
        set({ activeChatId: null, settingsOpen: false });
        return true;
      }
      if (cmd === '/tree') {
        set({ rightOpen: true, rightView: 'detail', detailTab: 'tree' });
        return true;
      }
      if (cmd === '/abort') {
        s.abortActiveChat();
        return true;
      }
      if (cmd === '/name' && arg) {
        s.renameActiveChat(arg);
        return true;
      }
      if (cmd === '/compact' && s.activeChatId) {
        if (isPendingChatId(s.activeChatId)) {
          s.showToast('新对话正在创建中，请稍候再执行压缩');
          return false;
        }
        const targetSessionId = s.activeChatId;
        void liveTransport
          .rpc({ method: 'sessions.compact', params: { sessionId: targetSessionId } })
          .then(() => {
            if (!currentHostConnection(s.activeHostId, generation)) return;
            set((cur) => ({
              hosts: cur.hosts.map((h) =>
                h.id !== s.activeHostId
                  ? h
                  : {
                      ...h,
                      chats: h.chats.map((c) =>
                        c.id === targetSessionId ? { ...c, compactionCount: (c.compactionCount ?? 0) + 1 } : c
                      )
                    }
              )
            }));
            s.showToast('已完成上下文压缩');
          })
          .catch((err) => s.showToast(`压缩失败：${err instanceof Error ? err.message : String(err)}`));
        return true;
      }
      if (cmd === '/fork' && s.activeChatId) {
        if (isPendingChatId(s.activeChatId)) {
          s.showToast('新对话正在创建中，请稍候再分叉');
          return false;
        }
        const sourceHostId = s.activeHostId;
        const oldSessionId = s.activeChatId;
        const sourceChat = s.hosts.find((h) => h.id === sourceHostId)?.chats.find((c) => c.id === oldSessionId);
        if (!sourceChat) return false;
        void forkChat(sourceChat, arg ? { entryId: arg } : {});
        return true;
      }
      if (cmd === '/ctx-status') {
        set({ rightOpen: true, rightView: 'detail', detailTab: 'context' });
        return true;
      }
      if (cmd && cmd.startsWith('/ctx-')) {
        if (!s.activeChatId || isPendingChatId(s.activeChatId)) {
          s.showToast(isPendingChatId(s.activeChatId) ? '新对话正在创建中，请稍候再执行指令' : '请先打开一个对话再执行 Magic Context 命令');
          return false;
        }
        void liveTransport
          .rpc({ method: 'sessions.prompt', params: { sessionId: s.activeChatId, text } })
          .then(() => s.showToast(`已执行 ${cmd}`))
          .catch((err) => s.showToast(`${cmd} 执行失败：${err instanceof Error ? err.message : String(err)}`));
        return true;
      }
    }

    const host = s.hosts.find((h) => h.id === s.activeHostId);
    if (!host) return false;
    const curChat = host.chats.find((c) => c.id === s.activeChatId);
    const activeEntry = resolveModelEntry(s.providers, s.activeModelKey);
    const effectiveThinking = activeEntry
      ? clampThinkingLevel(activeEntry.model.thinkingLevels, s.activeThinking)
      : s.activeThinking;
    const modelLabel = activeEntry
      ? formatModelWithThinking(s.providers, activeEntry.key, effectiveThinking)
      : 'Pi 默认模型';

    if (!curChat || (isPendingChatId(curChat.id) && curChat.createFailed)) {
      const retryTempId = curChat && isPendingChatId(curChat.id) && curChat.createFailed ? curChat.id : null;
      const explicitWsId = (curChat?.wsId || s.blankWsId || '').trim();
      const matchedWs = explicitWsId
        ? host.workspaces.find((w) => w.id === explicitWsId)
        : host.workspaces[0];
      if (!matchedWs) {
        s.showToast('请先选择或添加有效的工作区目录');
        set({ activeSheet: 'picker' });
        return false;
      }
      const wsId = matchedWs.id;
      const tempId = retryTempId || `pending-${++pendingCreateSeq}-${Date.now().toString(36)}`;
      const turn: ChatTurn = {
        id: `t-${Date.now().toString(36)}-${pendingCreateSeq}`,
        userText: text,
        steps: [],
        reply: '',
        stats: '',
        startedAt: Date.now(),
        changedFiles: []
      };
      const optimistic: ChatItem = {
        id: tempId,
        wsId,
        group: '今天',
        title: text.slice(0, 28),
        status: 'running',
        unread: false,
        model: modelLabel,
        ...(activeEntry ? { modelKey: activeEntry.key } : s.activeModelKey ? { modelKey: s.activeModelKey } : {}),
        ...(effectiveThinking ? { thinkingLevel: effectiveThinking } : {}),
        loaded: true,
        createFailed: false,
        turns: [turn],
        totalTurns: 1,
        queuedMsg: null
      };
      const control: PendingCreateControl = { queuedPrompts: [] };
      pendingCreateControls.set(tempId, control);
      set({
        activeChatId: tempId,
        ...(effectiveThinking && effectiveThinking !== s.activeThinking ? { activeThinking: effectiveThinking } : {}),
        hosts: s.hosts.map((h) =>
          h.id !== host.id
            ? h
            : {
                ...h,
                chats: retryTempId
                  ? h.chats.map((c) => (c.id === retryTempId ? optimistic : c))
                  : [optimistic, ...h.chats]
              }
        )
      });

      void liveTransport
        .rpc<{
          sessionId: string; recovered?: boolean; retried?: boolean;
          disposition?: string; result?: { disposition?: string };
        }>({
          method: 'sessions.create',
          params: {
            workspaceId: wsId,
            prompt: text,
            ...(s.activeModelKey ? { model: s.activeModelKey } : {}),
            ...(effectiveThinking ? { thinkingLevel: effectiveThinking } : {})
          }
        })
        .then((res) => {
          const realSessionId = res.sessionId;
          rebindComposerDraft(host.id, tempId, realSessionId);
          // Reconnection may have already loaded the real session before
          // the user checked a pending request. Never append a duplicate row.
          const handled = res.result?.disposition === 'handled' || res.disposition === 'handled';
          const refresh = res.recovered && (res.retried || !earlySessionEvents.has(realSessionId));
          set((cur) => ({
            activeChatId: cur.activeChatId === tempId ? realSessionId : cur.activeChatId,
            hosts: cur.hosts.map((h) =>
              h.id !== host.id
                ? h
                : {
                    ...h,
                    chats: h.chats.some(c => c.id === realSessionId)
                      ? h.chats.filter(c => c.id !== tempId)
                      : h.chats.map(c => c.id === tempId
                        ? { ...(handled ? finishHandledPrompt(c, turn.id) : c), id: realSessionId, createFailed: false, loaded: !refresh }
                        : c)
                  }
            )
          }));

          if (!currentHostConnection(host.id, generation)) {
            pendingCreateControls.delete(tempId);
            const unsent = control.queuedPrompts.map(p => p.text).join('\n\n');
            if (unsent) restoreComposerDraft(host.id, realSessionId, unsent, true);
            return;
          }
          if (handled && get().activeChatId === realSessionId) get().showToast('Pi 扩展已处理这条输入');
          // Replay any early host events that arrived for realSessionId before sessions.create returned
          const bucket = earlySessionEvents.get(realSessionId);
          if (bucket) {
            earlySessionEvents.delete(realSessionId);
            for (const evMsg of bucket.events) {
              get().handleLiveHostEvent(evMsg);
            }
            if (bucket.overflowed) {
              const getCurChat = () =>
                get()
                  .hosts.find((h) => h.id === host.id)
                  ?.chats.find((c) => c.id === realSessionId);

              const applyTerminalFallback = (terminalEv?: SessionEventMessage) => {
                if (!terminalEv || !currentHostConnection(host.id, generation)) return;
                const curChatItem = getCurChat();
                if (curChatItem && curChatItem.status === 'running') {
                  get().handleLiveHostEvent(terminalEv);
                }
              };

              const runSessionResync = (opts: {
                fromSeq: number;
                expectedStreamId?: string;
                fallbackTerminal?: SessionEventMessage;
                attempt: number;
                forceSnapshot?: boolean;
              }): void => {
                if (!currentHostConnection(host.id, generation) || !getCurChat()) return;
                const resyncState: ResyncSessionState = {
                  events: [],
                  overflowed: false,
                  maxObservedSeq: 0,
                  ...(opts.expectedStreamId ? { streamId: opts.expectedStreamId } : {})
                };
                resyncingSessions.set(realSessionId, resyncState);
                // A rewind, deletion or another connection may have removed or
                // replaced our buffer. A stale reply must not drain its successor.
                const takeBuffer = (): boolean => {
                  if (resyncingSessions.get(realSessionId) !== resyncState) return false;
                  resyncingSessions.delete(realSessionId);
                  return currentHostConnection(host.id, generation) && Boolean(getCurChat());
                };

                const syncParams: {
                  sessionId: string;
                  lastSeq?: number;
                  streamId?: string;
                  tailTurns?: number;
                  maxEntries?: number;
                  compactToolResults?: boolean;
                } = {
                  sessionId: realSessionId,
                  tailTurns: DEFAULT_SESSION_TAIL_TURNS,
                  maxEntries: DEFAULT_SESSION_PAGE_ENTRIES,
                  compactToolResults: true
                };
                if (!opts.forceSnapshot && opts.fromSeq > 0) {
                  syncParams.lastSeq = opts.fromSeq;
                  if (opts.expectedStreamId) {
                    syncParams.streamId = opts.expectedStreamId;
                  }
                }

                void liveTransport
                  .rpc<{
                    mode?: string;
                    events?: Array<{ seq: number; streamId?: string; event: Record<string, unknown> }>;
                    entries?: Array<Record<string, unknown>>;
                    startEntryIndex?: number;
                    endEntryIndex?: number;
                    hasMore?: boolean;
                    turnRanges?: Array<{ start: number; end: number }>;
                    totalTurns?: number;
                    totalCompactions?: number;
                    maxSeq?: number;
                    streamId?: string;
                    running?: boolean;
                  }>({
                    method: 'sessions.get',
                    params: syncParams
                  })
                  .then((syncRes) => {
                    if (!takeBuffer()) return;
                    flushPendingStreamDeltas(realSessionId);
                    const chatBeforeApply = getCurChat();
                    const resStreamId =
                      typeof syncRes?.streamId === 'string' && syncRes.streamId.trim()
                        ? syncRes.streamId.trim()
                        : undefined;
                    const isStaleReplay = Boolean(
                      resStreamId && chatBeforeApply?.seenStreamIds?.includes(resStreamId)
                    );

                    const combinedTerminal = resyncState.lastTerminalEvent ?? opts.fallbackTerminal;

                    if (!isStaleReplay) {
                      if (syncRes?.mode === 'delta' && Array.isArray(syncRes.events)) {
                        for (const item of syncRes.events) {
                          get().handleLiveHostEvent({
                            type: 'session_event',
                            sessionId: realSessionId,
                            seq: item.seq,
                            ...(item.streamId || resStreamId
                              ? { streamId: item.streamId || resStreamId }
                              : {}),
                            event: item.event
                          });
                        }
                      } else if (syncRes?.mode === 'snapshot' && Array.isArray(syncRes.entries)) {
                        const startIdx = typeof syncRes.startEntryIndex === 'number' ? syncRes.startEntryIndex : 0;
                        const endIdx = typeof syncRes.endEntryIndex === 'number' ? syncRes.endEntryIndex : undefined;
                        const { turns, compactionCount } = parseSessionEntries(syncRes.entries, {
                          idPrefix: `p${startIdx}`,
                          turnRanges: syncRes.turnRanges,
                          startEntryIndex: startIdx,
                          endEntryIndex: endIdx
                        });
                        const totalCompactions =
                          typeof syncRes.totalCompactions === 'number' ? syncRes.totalCompactions : compactionCount;
                        const hasOlderTurns = Boolean(syncRes.hasMore && startIdx > 0);
                        const totalTurns = typeof syncRes.totalTurns === 'number' ? syncRes.totalTurns : turns.length;
                        const maxSeq = typeof syncRes.maxSeq === 'number' ? syncRes.maxSeq : 0;
                        set((cur) => ({
                          hosts: cur.hosts.map((h) =>
                            h.id !== host.id
                              ? h
                              : {
                                  ...h,
                                  chats: h.chats.map((c) => {
                                    if (c.id !== realSessionId) return c;
                                    const nextStatus =
                                      syncRes.running === true
                                        ? 'running'
                                        : syncRes.running === false || combinedTerminal
                                          ? 'idle'
                                          : c.status;
                                    const streamCheck = resStreamId
                                      ? evaluateStreamSeq(c, maxSeq, resStreamId)
                                      : { accept: true as const, patch: maxSeq > 0 ? { lastEventSeq: Math.max(c.lastEventSeq ?? 0, maxSeq) } : {} };
                                    return {
                                      ...c,
                                      loaded: true,
                                      status: nextStatus,
                                      ...(turns.length > 0
                                        ? {
                                            turns,
                                            compactionCount: totalCompactions,
                                            hasOlderTurns,
                                            oldestEntryIndex: startIdx,
                                            loadingOlderTurns: false,
                                            hasNewerTurns: false,
                                            newestEntryIndex: undefined,
                                            loadingNewerTurns: false,
                                            totalTurns
                                          }
                                        : {}),
                                      ...(streamCheck.accept ? streamCheck.patch : {})
                                    };
                                  })
                                }
                          )
                        }));
                      }
                    }

                    // In a browser the last batch can still be waiting for rAF.
                    // Commit its sequence before deciding whether there is a gap.
                    flushPendingStreamDeltas(realSessionId);
                    const chatAfterSync = getCurChat();
                    const curSeqAfterSync = chatAfterSync?.lastEventSeq ?? 0;
                    const curStreamAfterSync = chatAfterSync?.lastEventStreamId;

                    // Keep only queued events that belong to the current/newer stream and follow curSeqAfterSync
                    const remainingQueued = resyncState.events.filter((ev) => {
                      if (ev.streamId && chatAfterSync?.seenStreamIds?.includes(ev.streamId)) return false;
                      if (ev.streamId && curStreamAfterSync && ev.streamId !== curStreamAfterSync) return true;
                      return ev.seq === 0 || ev.seq > curSeqAfterSync;
                    });
                    const firstQueuedPositiveSeq = remainingQueued.find((ev) => ev.seq > 0)?.seq ?? 0;
                    const hasLeadingGap =
                      firstQueuedPositiveSeq > 0 &&
                      curSeqAfterSync > 0 &&
                      firstQueuedPositiveSeq > curSeqAfterSync + 1 &&
                      (!remainingQueued[0]?.streamId || remainingQueued[0]?.streamId === curStreamAfterSync);

                    if (!hasLeadingGap) {
                      for (const liveEv of remainingQueued) {
                        get().handleLiveHostEvent(liveEv);
                      }
                    }

                    flushPendingStreamDeltas(realSessionId);
                    const chatAfterDrain = getCurChat();
                    const curSeqAfterDrain = chatAfterDrain?.lastEventSeq ?? 0;
                    const curStreamAfterDrain = chatAfterDrain?.lastEventStreamId ?? resyncState.streamId;

                    const hasTrailingGap =
                      resyncState.overflowed &&
                      (resyncState.maxObservedSeq === 0 || curSeqAfterDrain < resyncState.maxObservedSeq);

                    if ((hasLeadingGap || hasTrailingGap) && opts.attempt < MAX_RESYNC_ATTEMPTS && liveTransport.isConnected) {
                      const nextAttempt = opts.attempt + 1;
                      runSessionResync({
                        fromSeq: curSeqAfterDrain,
                        expectedStreamId: curStreamAfterDrain,
                        fallbackTerminal: combinedTerminal,
                        attempt: nextAttempt,
                        forceSnapshot: nextAttempt >= MAX_RESYNC_ATTEMPTS
                      });
                      return;
                    }

                    if (hasLeadingGap) {
                      for (const liveEv of remainingQueued) {
                        get().handleLiveHostEvent(liveEv);
                      }
                    }
                    applyTerminalFallback(combinedTerminal);
                  })
                  .catch(() => {
                    if (!takeBuffer()) return;
                    for (const liveEv of resyncState.events) {
                      get().handleLiveHostEvent(liveEv);
                    }
                    applyTerminalFallback(resyncState.lastTerminalEvent ?? opts.fallbackTerminal);
                  });
              };

              runSessionResync({
                fromSeq: bucket.maxBufferedSeq,
                expectedStreamId: bucket.streamId,
                fallbackTerminal: bucket.lastTerminalEvent,
                attempt: 1
              });
            }
          }

          if (refresh && get().activeHostId === host.id && get().activeChatId === realSessionId) {
            get().selectChat(realSessionId);
          }

          // Drain queued prompts or deferred abort requested while creation was still pending
          const ctrl = pendingCreateControls.get(tempId);
          pendingCreateControls.delete(tempId);
          if (ctrl && currentHostConnection(host.id, generation)) {
            if (ctrl.abortRequested) {
              void requestSessionAbort(host.id, realSessionId);
            } else {
              for (const qp of ctrl.queuedPrompts) {
                void sendFollowUp(host.id, realSessionId, qp.text, qp.streamingBehavior);
              }
            }
          }
        })
        .catch((err) => {
          pendingCreateControls.delete(tempId);
          const uncertain = err instanceof DeliveryUnknownError;
          const msg = err instanceof Error ? err.message : String(err);
          const input = [text, ...control.queuedPrompts.map(p => p.text)].join('\n\n');
          if (get().hosts.find(h => h.id === host.id)?.chats.some(c => c.id === tempId)) {
            restoreComposerDraft(host.id, tempId, input, true);
          }
          set((cur) => ({
            ...(cur.activeHostId === host.id && cur.activeChatId === tempId
              ? { pendingDraftRestore: { hostId: host.id, chatId: tempId, text: input, seq: Date.now() } } : {}),
            hosts: cur.hosts.map((h) =>
              h.id !== host.id
                ? h
                : {
                    ...h,
                    chats: h.chats.map((c) => {
                      if (c.id !== tempId) return c;
                      const last = c.turns[c.turns.length - 1];
                      return {
                        ...c,
                        status: 'idle',
                        createFailed: true,
                        queuedMsg: null,
                        turns: last
                          ? [
                              ...c.turns.slice(0, -1),
                              {
                                ...last,
                                steps: last.steps.map((st) => ({ ...st, running: false })),
                                reply: uncertain ? msg : `> **宿主机 Pi 执行失败**\n>\n> \`${msg}\`\n\n请检查工作区和模型配置后重新发送。`,
                                stats: uncertain ? '结果待确认' : '创建失败（可重试）'
                              }
                            ]
                          : c.turns
                      };
                    })
                  }
            )
          }));
          get().showToast(uncertain ? msg : `宿主机 RPC 失败：${msg}`);
        });
      return true;
    }

    if (isPendingChatId(curChat.id)) {
      const behavior: 'steer' | 'followUp' = s.steerMode === 'queue' ? 'followUp' : 'steer';
      let ctrl = pendingCreateControls.get(curChat.id);
      if (!ctrl) {
        ctrl = { queuedPrompts: [] };
        pendingCreateControls.set(curChat.id, ctrl);
      }
      if (ctrl.abortRequested) {
        s.showToast('正在等待中止，请稍后再发送');
        return false;
      }
      ctrl.queuedPrompts.push({ text, streamingBehavior: behavior });
      set({
        hosts: s.hosts.map((h) =>
          h.id !== host.id
            ? h
            : { ...h, chats: h.chats.map((c) => (c.id === curChat.id ? { ...c, queuedMsg: text } : c)) }
        )
      });
      s.showToast('新对话创建中，消息已暂存并在就绪后发送');
      return true;
    }

    if (curChat.status === 'running') {
      if (s.steerMode === 'queue') {
        set({
          hosts: s.hosts.map((h) =>
            h.id !== host.id
              ? h
              : { ...h, chats: h.chats.map((c) => (c.id === curChat.id ? { ...c, queuedMsg: text } : c)) }
          )
        });
      }
      void sendFollowUp(host.id, curChat.id, text, s.steerMode === 'queue' ? 'followUp' : 'steer');
      if (curChat.hasNewerTurns) {
        void get().jumpToLatestTurns(curChat.id);
      }
      return true;
    }

    const hadReclaimedBottom = Boolean(curChat.hasNewerTurns);
    const nextTurn: ChatTurn = {
      id: `t-${Date.now().toString(36)}-live-${++liveTurnSeq}`,
      userText: text,
      steps: [],
      reply: '',
      stats: '',
      startedAt: Date.now(),
      changedFiles: []
    };
    set({
      hosts: s.hosts.map((h) =>
        h.id !== host.id
          ? h
          : {
              ...h,
              chats: h.chats.map((c) =>
                c.id === curChat.id
                  ? {
                      ...c,
                      status: 'running',
                      awaitingRemoteTurn: undefined,
                      hasNewerTurns: false,
                      newestEntryIndex: undefined,
                      loadingNewerTurns: false,
                      ...(c.totalTurns !== undefined ? { totalTurns: c.totalTurns + 1 } : {}),
                      turns: hadReclaimedBottom ? [nextTurn] : [...c.turns, nextTurn]
                    }
                  : c
              )
            }
      )
    });

    // If lower turns were reclaimed while reading history, queue a tail snapshot BEFORE
    // sessions.prompt on the ordered transport so the host returns the exact pre-prompt tail
    // and we can seamlessly prepend it before nextTurn while nextTurn streams live.
    if (hadReclaimedBottom) {
      const chatIdForBackfill = curChat.id;
      const hostIdForBackfill = host.id;
      void liveTransport
        .rpc<{
          mode: string;
          entries?: Array<Record<string, unknown>>;
          startEntryIndex?: number;
          endEntryIndex?: number;
          hasMore?: boolean;
          turnRanges?: Array<{ start: number; end: number }>;
          totalTurns?: number;
          totalCompactions?: number;
        }>({
          method: 'sessions.get',
          params: {
            sessionId: chatIdForBackfill,
            tailTurns: DEFAULT_SESSION_TAIL_TURNS,
            maxEntries: DEFAULT_SESSION_PAGE_ENTRIES,
            compactToolResults: true
          }
        })
        .then((res) => {
          if (!Array.isArray(res.entries) || res.entries.length === 0) return;
          const startIdx = typeof res.startEntryIndex === 'number' ? res.startEntryIndex : 0;
          const endIdx = typeof res.endEntryIndex === 'number' ? res.endEntryIndex : undefined;
          const { turns: tailTurns } = parseSessionEntries(res.entries, {
            idPrefix: `p${startIdx}`,
            turnRanges: res.turnRanges,
            startEntryIndex: startIdx,
            endEntryIndex: endIdx
          });
          if (tailTurns.length === 0) return;
          set((cur) => ({
            hosts: cur.hosts.map((h) =>
              h.id !== hostIdForBackfill
                ? h
                : {
                    ...h,
                    chats: h.chats.map((c) => {
                      if (c.id !== chatIdForBackfill || c.hasNewerTurns || c.turns[0]?.id !== nextTurn.id ||
                          !currentHostConnection(hostIdForBackfill, generation)) return c;
                      const existingIds = new Set(c.turns.map((t) => t.id));
                      const dedupTail = tailTurns.filter((t) => !existingIds.has(t.id));
                      return {
                        ...c,
                        turns: [...dedupTail, ...c.turns],
                        hasOlderTurns: Boolean(res.hasMore && startIdx > 0),
                        oldestEntryIndex: startIdx,
                        ...(typeof res.totalTurns === 'number' ? { totalTurns: res.totalTurns + 1 } : {}),
                        ...(typeof res.totalCompactions === 'number' ? { compactionCount: res.totalCompactions } : {})
                      };
                    })
                  }
            )
          }));
        })
        .catch(() => {});
    }

    void liveTransport
      .rpc<{ retried?: boolean; disposition?: string }>({ method: 'sessions.prompt', params: { sessionId: curChat.id, text } })
      .then((result) => {
        if (!currentHostConnection(host.id, generation)) return;
        if (result?.disposition === 'handled') {
          set(cur => ({
            hosts: cur.hosts.map(h => h.id !== host.id ? h : {
              ...h, chats: h.chats.map(c => c.id !== curChat.id ? c : finishHandledPrompt(c, nextTurn.id))
            })
          }));
          if (get().activeChatId === curChat.id) get().showToast('Pi 扩展已处理这条输入');
        }
        if (!result?.retried) return;
        // A status check succeeded. No new agent events will be emitted.
        set(cur => ({
          hosts: cur.hosts.map(h => h.id !== host.id ? h : {
            ...h,
            chats: h.chats.map(c => c.id !== curChat.id ? c : { ...c, loaded: false })
          })
        }));
        if (get().activeChatId === curChat.id) get().selectChat(curChat.id);
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        const uncertain = err instanceof DeliveryUnknownError;
        set((cur) => ({
          hosts: cur.hosts.map((h) =>
            h.id !== host.id
              ? h
              : {
                  ...h,
                  chats: h.chats.map((c) => {
                    if (c.id !== curChat.id) return c;
                    const last = c.turns[c.turns.length - 1];
                    if (last?.id !== nextTurn.id || (uncertain && (last.reply || last.steps.length))) return c;
                    return {
                      ...c,
                      status: 'idle',
                      turns: last
                        ? [
                            ...c.turns.slice(0, -1),
                            {
                              ...last,
                              steps: last.steps.map((st) => ({ ...st, running: false })),
                              reply: uncertain ? msg : `> **宿主机 Pi 执行失败**：\`${msg}\``,
                              stats: uncertain ? '结果待确认' : '执行失败'
                            }
                          ]
                        : c.turns
                    };
                  })
                }
          )
        }));
        get().showToast(uncertain ? msg : `发送失败：${msg}`);
      });
    return true;
  },

  abortActiveChat: async () => {
    const s = get();
    const id = s.activeChatId;
    if (!id) return;
    if (!currentHostConnection(s.activeHostId, hydrationSeq)) {
      s.showToast('当前未连接对应宿主机，无法中止生成');
      return;
    }
    if (isPendingChatId(id)) {
      const ctrl = pendingCreateControls.get(id);
      if (!ctrl) return;
      ctrl.abortRequested = true;
      ctrl.queuedPrompts = [];
      s.showToast('新对话创建完成后将请求中止');
      return;
    }
    await requestSessionAbort(s.activeHostId, id);
  },

  rewindTurn: async (turnId, opts) => {
    const s = get();
    if (!s.connectedHostId || !currentHostConnection(s.activeHostId, hydrationSeq)) {
      s.showToast('请先连接到宿主机');
      return { ok: false };
    }
    const hostId = s.activeHostId;
    const chatId = s.activeChatId;
    const generation = hydrationSeq;
    if (!chatId || isPendingChatId(chatId)) {
      s.showToast('新对话正在创建中，请稍候再撤回');
      return { ok: false };
    }
    const host = s.hosts.find((h) => h.id === hostId);
    const chat = host?.chats.find((c) => c.id === chatId);
    if (!chat) return { ok: false };
    const turnIndex = chat.turns.findIndex((t) => t.id === turnId);
    if (turnIndex < 0) return { ok: false };
    const targetTurn = chat.turns[turnIndex]!;

    const key = sessionOperationKey(hostId, chatId);
    if (pendingRewinds.has(key)) return { ok: false };
    let locator: ForkLocator & { expectedUserTurns?: number };
    if (targetTurn.userEntryId) {
      locator = {
        entryId: targetTurn.userEntryId,
        ...(targetTurn.userText ? { expectedText: targetTurn.userText } : {})
      };
    } else if (!chat.hasNewerTurns) {
      let countAfter = 0;
      for (let i = turnIndex + 1; i < chat.turns.length; i++) {
        if (chat.turns[i]!.userText) countAfter += 1;
      }
      locator = {
        userIndexFromEnd: countAfter,
        ...(typeof chat.totalTurns === 'number' ? { expectedUserTurns: chat.totalTurns } : {}),
        ...(targetTurn.userText ? { expectedText: targetTurn.userText } : {})
      };
    } else {
      s.showToast('请先滚动至最新消息或刷新历史后再撤回此条消息');
      return { ok: false };
    }

    pendingRewinds.set(key, 'waiting');
    try {
      const res = await liveTransport.rpc<{
        ok?: boolean;
        rewound?: boolean;
        inMemoryOnly?: boolean;
        rewoundEntryId?: string;
        text?: string;
        remainingEntries?: number;
        remainingTurns?: number;
      }>({
        method: 'sessions.rewind',
        params: { sessionId: chatId, ...locator }
      });

      if (!res?.ok || (!res.rewound && !res.inMemoryOnly)) throw new Error('宿主机未确认撤回，已保留记录');
      const restoredText = typeof res.text === 'string' && res.text ? res.text : targetTurn.userText;
      const source = () => get().hosts.find(h => h.id === hostId)?.chats.find(c => c.id === chatId);
      const stillActive = () => get().activeChatId === chatId && currentHostConnection(hostId, generation);
      if (!currentHostConnection(hostId, generation) || !source()) {
        if (source()) restoreComposerDraft(hostId, chatId, restoredText, true);
        return { ok: true, text: restoredText };
      }
      pendingRewinds.set(key, 'refreshing');
      clearPendingStreamDeltas(chatId);
      const stillHere = stillActive();

      set((cur) => ({
        ...(stillHere && opts?.resendText === undefined
          ? { pendingDraftRestore: { hostId, chatId, text: restoredText, seq: Date.now(), force: true, focus: true } }
          : {}),
        hosts: cur.hosts.map((h) =>
          h.id !== hostId
            ? h
            : {
                ...h,
                chats: h.chats.map((c) => {
                  if (c.id !== chatId) return c;
                  const idxNow = c.turns.findIndex((t) => t.id === turnId);
                  return {
                    ...c,
                    // A page may have replaced the visible window during the RPC.
                    // Reload when the target was evicted, never cut an unrelated row.
                    turns: idxNow >= 0 ? c.turns.slice(0, idxNow) : [],
                    loaded: idxNow > 0 || (idxNow === 0 && !(res.remainingTurns ?? c.hasOlderTurns)),
                    awaitingRemoteTurn: undefined,
                    historyRequest: undefined,
                    historyError: undefined,
                    loadingOlderTurns: false,
                    loadingNewerTurns: false,
                    status: 'idle',
                    queuedMsg: null,
                    hasNewerTurns: false,
                    newestEntryIndex:
                      typeof res?.remainingEntries === 'number' ? res.remainingEntries : c.newestEntryIndex,
                    totalTurns: typeof res?.remainingTurns === 'number' ? res.remainingTurns : c.totalTurns,
                    lastEventSeq: undefined,
                    lastEventStreamId: undefined,
                    seenStreamIds: c.lastEventStreamId
                      ? [...(c.seenStreamIds || []), c.lastEventStreamId].slice(-MAX_SEEN_STREAM_IDS) : c.seenStreamIds
                  };
                })
              }
        )
      }));

      if (stillHere && stillActive() && !source()?.loaded) await loadHistory(chatId, 'open');
      const current = source();
      if (!current) return { ok: true, text: restoredText };
      // A refreshed window can be delayed, fail, or contain a prompt sent by
      // another client. Only regenerate at the exact acknowledged tail.
      const unchanged = current.loaded && current.status === 'idle' && !current.historyRequest &&
        (res.remainingTurns === undefined || current.totalTurns === res.remainingTurns);
      if (!stillHere || !stillActive() || (opts?.resendText !== undefined && !unchanged)) {
        restoreComposerDraft(hostId, chatId, restoredText, true);
        if (stillActive()) get().showToast('已撤回，历史发生变化或加载失败，原文已放回输入框');
      } else if (opts?.resendText !== undefined) {
        pendingRewinds.delete(key);
        if (!get().sendMessageOrCommand(opts.resendText)) restoreComposerDraft(hostId, chatId, restoredText, true);
      } else {
        get().showToast('已撤回到输入框，修改后可重新发送');
      }
      return { ok: true, text: restoredText };
    } catch (err) {
      get().showToast(`撤回失败：${err instanceof Error ? err.message : String(err)}`);
      return { ok: false };
    } finally {
      pendingRewinds.delete(key);
    }
  },

  forkFromTurn: async (turnId) => {
    const s = get();
    if (!s.connectedHostId || !currentHostConnection(s.activeHostId, hydrationSeq)) {
      s.showToast('请先连接到宿主机');
      return false;
    }
    const sourceHostId = s.activeHostId;
    const oldSessionId = s.activeChatId;
    if (!oldSessionId || isPendingChatId(oldSessionId)) {
      s.showToast('新对话正在创建中，请稍候再分叉');
      return false;
    }
    const sourceChat = s.hosts.find((h) => h.id === sourceHostId)?.chats.find((c) => c.id === oldSessionId);
    if (!sourceChat) return false;
    const turnIndex = sourceChat.turns.findIndex((t) => t.id === turnId);
    if (turnIndex < 0) return false;
    const targetTurn = sourceChat.turns[turnIndex]!;

    const forkParams: ForkLocator = {};

    if (targetTurn.userEntryId) {
      forkParams.entryId = targetTurn.userEntryId;
    } else if (!sourceChat.hasNewerTurns) {
      let countAfter = 0;
      for (let i = turnIndex + 1; i < sourceChat.turns.length; i++) {
        if (sourceChat.turns[i]!.userText) countAfter += 1;
      }
      forkParams.userIndexFromEnd = countAfter;
      if (targetTurn.userText) forkParams.expectedText = targetTurn.userText;
    } else {
      s.showToast('请先滚动至最新消息或刷新历史后再分叉此条消息');
      return false;
    }
    return forkChat(sourceChat, forkParams, targetTurn.userText);
  },

  renameActiveChat: (title) => {
    const id = get().activeChatId;
    if (id) get().renameChat(id, title);
  },

  renameChat: async (chatId, title) => {
    const clean = title.trim();
    if (clean) await saveSessionEdit(get().activeHostId, chatId, { title: clean }, `已重命名对话：${clean}`);
  },

  togglePinChat: async (chatId) => {
    const s = get();
    const target = s.hosts.find(h => h.id === s.activeHostId)?.chats.find(c => c.id === chatId);
    if (!target) return;
    await saveSessionEdit(s.activeHostId, chatId, { pinned: !target.pinned }, target.pinned ? '已取消置顶' : '已置顶对话');
  },

  setArchiveChat: async (chatId, archived) => {
    await saveSessionEdit(get().activeHostId, chatId, { archived },
      archived ? '已归档对话，可在「设置 → 数据管理」复原' : '已复原对话');
  },

  deleteChat: async (chatId) => {
    const s = get();
    const hostId = s.activeHostId;
    const generation = hydrationSeq;
    const isDraft = isPendingChatId(chatId);

    const removeLocalChat = () => {
      setComposerDraft(hostId, chatId, '');
      if (get().activeHostId === hostId && generation === hydrationSeq) {
        pendingCreateControls.delete(chatId);
        earlySessionEvents.delete(chatId);
        resyncingSessions.delete(chatId);
      }
      set((cur) => ({
        activeChatId: cur.activeHostId === hostId && cur.activeChatId === chatId ? null : cur.activeChatId,
        pendingUiRequests: cur.activeHostId !== hostId ? cur.pendingUiRequests : cur.pendingUiRequests.filter((r) => r.sessionId !== chatId),
        hosts: cur.hosts.map((h) =>
          h.id !== hostId
            ? h
            : {
                ...h,
                chats: h.chats.filter((c) => c.id !== chatId)
              }
        )
      }));
    };

    if (isDraft) {
      removeLocalChat();
      get().showToast('已丢弃未保存的草稿');
      return true;
    }

    if (!currentHostConnection(hostId, generation)) {
      s.showToast('当前未连接宿主机，无法删除已保存会话');
      return false;
    }

    try {
      const res = await liveTransport.rpc<{
        ok?: boolean;
        deleted?: boolean;
        status?: string;
        alreadyGone?: boolean;
      }>({ method: 'sessions.delete', params: { sessionId: chatId } });

      if (res?.ok !== false && (res?.status === 'deleted' || res?.deleted === true)) {
        removeLocalChat();
        if (get().activeHostId !== hostId) return true;
        get().showToast('已永久删除对话');
        if (get().settingsOpen && get().settingsPage === 'data') {
          void get().fetchDiskUsage();
        }
        return true;
      }

      if (res?.ok === true && res?.status === 'not_found' && res?.alreadyGone === true) {
        removeLocalChat();
        if (get().activeHostId !== hostId) return true;
        get().showToast('会话文件已不存在，已从列表移除');
        if (get().settingsOpen && get().settingsPage === 'data') {
          void get().fetchDiskUsage();
        }
        return true;
      }

      get().showToast('删除失败：宿主机未能确认删除会话文件，已保留记录');
      return false;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`删除失败：${msg}`);
      return false;
    }
  },

  restoreAllArchivedChats: async () => {
    const s = get();
    const hostId = s.activeHostId;
    const generation = hydrationSeq;
    const chats = s.hosts.find(h => h.id === hostId)?.chats.filter(c => c.archived) ?? [];
    if (!chats.length) return;
    let next = 0;
    let restored = 0;
    const restore = async () => {
      while (next < chats.length && get().activeHostId === hostId && generation === hydrationSeq) {
        const id = chats[next++]!.id;
        if (await saveSessionEdit(hostId, id, { archived: false })) restored++;
      }
    };
    await Promise.all(Array.from({ length: Math.min(chats.length, 4) }, restore));
    if (get().activeHostId !== hostId) return;
    const failed = chats.length - restored;
    get().showToast(`已复原 ${restored} 个归档对话` + (failed ? `，${failed} 个复原失败，请检查连接后重试` : ''));
  },

  deleteAllArchivedChats: async () => {
    const s = get();
    const hostId = s.activeHostId;
    const generation = hydrationSeq;
    const host = s.hosts.find((h) => h.id === hostId);
    const archivedIds = (host?.chats ?? []).filter((c) => c.archived).map((c) => c.id);
    if (archivedIds.length === 0) return { succeeded: 0, alreadyGone: 0, failed: 0 };

    const draftIds = archivedIds.filter((id) => isPendingChatId(id));
    const persistedIds = archivedIds.filter((id) => !isPendingChatId(id));

    const removedIds = new Set<string>(draftIds);
    let succeeded = draftIds.length;
    let alreadyGone = 0;
    let failed = 0;
    let haltedOnReadError = false;

    if (persistedIds.length > 0 && !currentHostConnection(hostId, generation)) {
      if (draftIds.length > 0) {
        for (const id of draftIds) setComposerDraft(hostId, id, '');
        set((cur) => ({
          activeChatId: cur.activeHostId === hostId && cur.activeChatId && removedIds.has(cur.activeChatId) ? null : cur.activeChatId,
          hosts: cur.hosts.map((h) =>
            h.id !== hostId ? h : { ...h, chats: h.chats.filter((c) => !removedIds.has(c.id)) }
          )
        }));
      }
      get().showToast('当前未连接宿主机，无法删除已保存的归档会话');
      return { succeeded, alreadyGone, failed: persistedIds.length };
    }

    // Run persisted deletes sequentially so directory-level read errors halt batch cleanup immediately
    for (let i = 0; i < persistedIds.length; i++) {
      if (!currentHostConnection(hostId, generation)) {
        failed += persistedIds.length - i;
        break;
      }
      const id = persistedIds[i]!;
      try {
        const res = await liveTransport.rpc<{
          ok?: boolean;
          deleted?: boolean;
          status?: string;
          alreadyGone?: boolean;
        }>({ method: 'sessions.delete', params: { sessionId: id } });
        if (res?.ok !== false && (res?.status === 'deleted' || res?.deleted === true)) {
          removedIds.add(id);
          succeeded += 1;
        } else if (res?.ok === true && res?.status === 'not_found' && res?.alreadyGone === true) {
          removedIds.add(id);
          alreadyGone += 1;
        } else {
          failed += 1;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/SESSION_READ_ERROR|不可读/i.test(msg)) {
          haltedOnReadError = true;
          failed += persistedIds.length - i;
          break;
        }
        failed += 1;
      }
    }

    if (removedIds.size > 0) {
      for (const id of removedIds) setComposerDraft(hostId, id, '');
      if (get().activeHostId === hostId && generation === hydrationSeq) {
        for (const id of removedIds) {
          pendingCreateControls.delete(id);
          earlySessionEvents.delete(id);
          resyncingSessions.delete(id);
        }
      }
      set((cur) => ({
        activeChatId: cur.activeHostId === hostId && cur.activeChatId && removedIds.has(cur.activeChatId) ? null : cur.activeChatId,
        pendingUiRequests: cur.activeHostId !== hostId ? cur.pendingUiRequests : cur.pendingUiRequests.filter((r) => !removedIds.has(r.sessionId)),
        hosts: cur.hosts.map((h) =>
          h.id !== hostId ? h : { ...h, chats: h.chats.filter((c) => !removedIds.has(c.id)) }
        )
      }));
    }

    if (get().activeHostId !== hostId) return { succeeded, alreadyGone, failed };
    if (get().settingsOpen && get().settingsPage === 'data') {
      void get().fetchDiskUsage();
    }

    const doneCount = succeeded + alreadyGone;
    if (haltedOnReadError) {
      get().showToast(`会话目录存在读取异常，已中止批量清理并保留 ${failed} 个会话（请检查权限后重试）`);
    } else if (failed === 0) {
      if (alreadyGone > 0 && succeeded > 0) {
        get().showToast(`已删除 ${succeeded} 个归档对话，另有 ${alreadyGone} 个文件已不存在已清理`);
      } else if (alreadyGone > 0) {
        get().showToast(`${alreadyGone} 个归档会话文件已不存在，已清理列表`);
      } else {
        get().showToast(`已清空 ${succeeded} 个归档对话`);
      }
    } else if (doneCount > 0) {
      get().showToast(`已清理 ${doneCount} 个归档对话，${failed} 个删除失败已保留（可重试）`);
    } else {
      get().showToast(`清空归档失败：${failed} 个会话未能删除，已保留记录`);
    }

    return { succeeded, alreadyGone, failed };
  },

  fetchDiskUsage: async () => {
    if (!liveTransport.isConnected) return null;
    set({ diskUsageLoading: true });
    try {
      const res = await liveTransport.rpc<HostDiskUsageResult>({ method: 'host.diskUsage', params: {} });
      set({ diskUsage: res, diskUsageLoading: false });
      return res;
    } catch {
      set({ diskUsageLoading: false });
      return null;
    }
  },

  selectModel: async (modelKey, thinking) => {
    const s = get();
    const found = resolveModelEntry(s.providers, modelKey);
    if (!found) return false;
    const levels = found.model.thinkingLevels && found.model.thinkingLevels.length > 0
      ? found.model.thinkingLevels
      : ['off'];
    const nextT = clampThinkingLevel(levels, thinking ?? s.activeThinking);

    const targetHostId = s.activeHostId;
    const targetChatId = s.activeChatId;

    // Draft / blank / offline chat: update local preference directly
    if (!liveTransport.isConnected || s.connectedHostId !== targetHostId || !targetChatId || isPendingChatId(targetChatId)) {
      const label = formatModelWithThinking(s.providers, found.key, nextT);
      set((cur) => ({
        activeModelKey: found.key,
        activeThinking: nextT,
        hosts: cur.hosts.map((h) =>
          h.id !== targetHostId
            ? h
            : {
                ...h,
                chats: h.chats.map((c) =>
                  c.id === targetChatId ? { ...c, model: label, modelKey: found.key, thinkingLevel: nextT } : c
                )
              }
        )
      }));
      return true;
    }

    const [providerId, ...rest] = found.key.split('/');
    const prevThinking = s.activeThinking;

    try {
      const res = await liveTransport.rpc<{
        ok?: boolean;
        partial?: boolean;
        modelApplied?: boolean;
        thinkingApplied?: boolean;
        model?: string;
        thinkingLevel?: string;
        warning?: string;
      }>({
        method: 'sessions.setModel',
        params: { sessionId: targetChatId, providerId: providerId!, modelId: rest.join('/'), thinkingLevel: nextT }
      });

      const appliedModel = res?.model || found.key;
      const appliedEntry = resolveModelEntry(get().providers, appliedModel);
      const rawAppliedThinking = res?.thinkingLevel ?? (res?.partial ? prevThinking : nextT);
      const appliedThinking = appliedEntry
        ? clampThinkingLevel(appliedEntry.model.thinkingLevels, rawAppliedThinking)
        : rawAppliedThinking;
      const appliedLabel = formatModelWithThinking(get().providers, appliedModel, appliedThinking);

      set((cur) => ({
        activeModelKey: cur.activeChatId === targetChatId ? appliedModel : cur.activeModelKey,
        activeThinking: cur.activeChatId === targetChatId ? appliedThinking : cur.activeThinking,
        hosts: cur.hosts.map((h) =>
          h.id !== targetHostId
            ? h
            : {
                ...h,
                chats: h.chats.map((c) =>
                  c.id === targetChatId
                    ? { ...c, model: appliedLabel, modelKey: appliedModel, thinkingLevel: appliedThinking }
                    : c
                )
              }
        )
      }));

      if (res?.partial) {
        get().showToast(res.warning || '模型已切换，但推理等级设置失败，已保留实际生效配置');
        return false;
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`切换模型失败：${msg}`);
      return false;
    }
  },

  togglePinModel: (providerId, modelId) => {
    const s = get();
    const prov = s.providers.find((p) => p.id === providerId);
    if (!prov || prov.authType === 'none') {
      s.showToast('请先为该供应商配置密钥后再勾选模型');
      return;
    }
    const providers = s.providers.map((p) =>
      p.id !== providerId
        ? p
        : { ...p, models: p.models.map((m) => (m.id === modelId ? { ...m, pinned: !m.pinned } : m)) }
    );
    set({ providers });
    const enabledModels = providers.flatMap((p) =>
      p.authType === 'none' ? [] : p.models.filter((m) => m.pinned).map((m) => `${p.id}/${m.id}`)
    );
    if (liveTransport.isConnected) {
      void liveTransport
        .rpc({ method: 'models.setEnabled', params: { enabledModels, defaultModel: s.defaultModelKey || enabledModels[0] } })
        .catch(() => {});
    }
  },

  setDefaultModel: (defaultModelKey) => {
    set({ defaultModelKey });
    get().selectModel(defaultModelKey);
    const s = get();
    const enabledModels = s.providers.flatMap((p) =>
      p.authType === 'none' ? [] : p.models.filter((m) => m.pinned).map((m) => `${p.id}/${m.id}`)
    );
    if (liveTransport.isConnected) {
      void liveTransport
        .rpc({ method: 'models.setEnabled', params: { enabledModels, defaultModel: defaultModelKey } })
        .catch(() => {});
    }
    get().showToast('已更新默认模型');
  },

  setTitleSummaryModel: async (modelKey) => {
    const prev = get().titleSummaryModel;
    const clean = modelKey.trim();
    set({ titleSummaryModel: clean });
    if (liveTransport.isConnected) {
      try {
        const res = await liveTransport.rpc<{ titleSummaryModel?: string }>({
          method: 'host.updateSettings',
          params: { titleSummaryModel: clean }
        });
        set({ titleSummaryModel: res.titleSummaryModel ?? clean });
      } catch (err) {
        set({ titleSummaryModel: prev });
        get().showToast(`保存标题总结模型失败：${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    }
    get().showToast(clean ? '已更新标题总结模型' : '已关闭自动标题总结');
    return true;
  },

  updateProviderConfig: (providerId, patch) => {
    const s = get();
    const providers = s.providers.map((p) => {
      if (p.id !== providerId) return p;
      const nextHeaders = patch.headers ?? p.headers;
      const hasKey = Boolean(patch.apiKey && patch.apiKey.trim());
      const nextAuthType = hasKey ? 'apikey' : p.authType;
      const nextAuthLabel = hasKey
        ? `API Key · ${patch.apiKey!.trim().slice(0, 6)}…${patch.apiKey!.trim().slice(-4)}`
        : p.custom && p.authType === 'custom'
          ? nextHeaders.length > 0
            ? `自定义请求头 (${nextHeaders.length})`
            : '免密 · models.json'
          : p.authLabel;
      return {
        ...p,
        baseUrl: patch.baseUrl?.trim() || p.baseUrl,
        headers: nextHeaders,
        authType: nextAuthType,
        authLabel: nextAuthLabel
      };
    });
    set({ providers });
    const updated = providers.find((p) => p.id === providerId);
    if (liveTransport.isConnected && updated) {
      void liveTransport
        .rpc<{ providers: PiProviderEntry[] }>({
          method: 'providers.upsert',
          params: {
            provider: {
              id: updated.id,
              name: updated.name,
              custom: updated.custom,
              api: updated.api,
              baseUrl: updated.baseUrl,
              apiKey: patch.apiKey?.trim() || undefined,
              headers: updated.headers
            }
          }
        })
        .then((res) => {
          if (res.providers?.length) set({ providers: res.providers });
        })
        .catch(() => {});
    }
    s.showToast('已保存到宿主机 ~/.pi/agent 配置');
  },

  testProvider: async (params) => {
    if (!liveTransport.isConnected) {
      return { ok: false, latencyMs: 0, message: '请先连接宿主机后再测试' };
    }
    try {
      return await liveTransport.rpc<ProviderTestResult>({
        method: 'providers.test',
        params
      });
    } catch (err) {
      return {
        ok: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : String(err)
      };
    }
  },

  addCustomProvider: (prov) => {
    const s = get();
    const rawId = prov.id.trim() || prov.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const id = s.providers.some((p) => p.id === rawId) ? `${rawId}-${Date.now().toString().slice(-3)}` : rawId;
    const hasKey = Boolean(prov.apiKey?.trim());
    const entry: PiProviderEntry = {
      id,
      name: prov.name.trim(),
      custom: true,
      api: prov.api,
      baseUrl: prov.baseUrl.trim(),
      authType: hasKey ? 'apikey' : 'custom',
      authLabel: hasKey
        ? `API Key · ${prov.apiKey!.trim().slice(0, 6)}…${prov.apiKey!.trim().slice(-4)}`
        : prov.headers.length > 0
          ? `自定义请求头 (${prov.headers.length})`
          : '免密 · models.json',
      headers: prov.headers,
      models: []
    };
    set({ providers: [...s.providers, entry] });
    if (liveTransport.isConnected) {
      void liveTransport
        .rpc<{ providers: PiProviderEntry[] }>({
          method: 'providers.upsert',
          params: {
            provider: {
              id: entry.id,
              name: entry.name,
              custom: true,
              api: entry.api,
              baseUrl: entry.baseUrl,
              apiKey: prov.apiKey?.trim() || undefined,
              headers: entry.headers
            }
          }
        })
        .then((res) => {
          if (res.providers?.length) set({ providers: res.providers });
        })
        .catch(() => {});
    }
    s.showToast(`已添加自定义供应商「${entry.name}」`);
    return id;
  },

  deleteCustomProvider: (providerId) => {
    set((s) => ({
      providers: s.providers.filter((p) => p.id !== providerId),
      selectedProviderId: null,
      settingsPage: 'models'
    }));
    if (liveTransport.isConnected) {
      void liveTransport.rpc({ method: 'providers.delete', params: { providerId } }).catch(() => {});
    }
    get().showToast('已删除自定义供应商');
  },

  addCustomModel: (providerId, model) => {
    const s = get();
    const prov = s.providers.find((p) => p.id === providerId);
    if (!prov) return;
    if (prov.models.some((m) => m.id === model.id)) {
      s.showToast(`模型 ${model.id} 已存在于「${prov.name}」列表中`);
      return;
    }
    const configured = prov.authType !== 'none';
    const nextModel: PiModelEntry = { ...model, pinned: configured, custom: true };
    set({
      providers: s.providers.map((p) => (p.id === providerId ? { ...p, models: [...p.models, nextModel] } : p))
    });
    if (liveTransport.isConnected) {
      void liveTransport
        .rpc<{ providers: PiProviderEntry[] }>({
          method: 'models.addCustom',
          params: { providerId, model: nextModel }
        })
        .then((res) => {
          if (res.providers?.length) set({ providers: res.providers });
        })
        .catch((err) => {
          get().showToast(`添加模型失败：${err instanceof Error ? err.message : String(err)}`);
        });
    }
    s.showToast(`已添加模型 ${model.name}`);
  },

  updateModelConfig: (providerId, modelId, patch) => {
    const s = get();
    const modelKey = `${providerId}/${modelId}`;
    let nextActiveThinking = s.activeThinking;

    const nextProviders = s.providers.map((p) => {
      if (p.id !== providerId) return p;
      return {
        ...p,
        models: p.models.map((m) => {
          if (m.id !== modelId) return m;
          const nextName = patch.name?.trim() || m.name;
          const nextLevels = patch.resetThinkingLevels
            ? m.defaultThinkingLevels && m.defaultThinkingLevels.length > 0
              ? [...m.defaultThinkingLevels]
              : m.reasoning
                ? [...DEFAULT_REASONING_THINKING_LEVELS]
                : ['off']
            : patch.thinkingLevels && patch.thinkingLevels.length > 0
              ? patch.thinkingLevels
              : patch.reasoning !== undefined
                ? patch.reasoning
                  ? m.thinkingLevels?.some((l) => l !== 'off')
                    ? m.thinkingLevels
                    : [...DEFAULT_REASONING_THINKING_LEVELS]
                  : ['off']
                : m.thinkingLevels;
          const nextReasoning = patch.resetThinkingLevels
            ? Boolean(nextLevels?.some((l) => l !== 'off'))
            : patch.reasoning !== undefined
              ? patch.reasoning
              : nextLevels
                ? nextLevels.some((l) => l !== 'off')
                : m.reasoning;
          const nextVision = patch.vision !== undefined ? patch.vision : m.vision;
          const nextVideo = patch.video !== undefined ? patch.video : m.video;
          if (s.activeModelKey === modelKey && nextLevels?.length) {
            nextActiveThinking = clampThinkingLevel(nextLevels, nextActiveThinking);
          }
          const nextCustom = patch.resetThinkingLevels
            ? undefined
            : patch.thinkingLevels !== undefined
              ? Boolean(
                  m.defaultThinkingLevels &&
                    nextLevels &&
                    nextLevels.join(',') !== m.defaultThinkingLevels.join(',')
                )
              : m.thinkingLevelsCustom;
          return {
            ...m,
            name: nextName,
            shortName: nextName.length > 18 ? `${nextName.slice(0, 17)}…` : nextName,
            contextWindow: patch.contextWindow && patch.contextWindow > 0 ? patch.contextWindow : m.contextWindow,
            ...(patch.maxTokens !== undefined
              ? patch.maxTokens > 0
                ? { maxTokens: patch.maxTokens }
                : { maxTokens: undefined }
              : {}),
            reasoning: nextReasoning,
            thinkingLevels: nextLevels,
            ...(nextCustom ? { thinkingLevelsCustom: true } : { thinkingLevelsCustom: undefined }),
            vision: nextVision,
            ...(nextVideo ? { video: true } : { video: undefined })
          };
        })
      };
    });

    set((cur) => ({
      providers: nextProviders,
      ...(nextActiveThinking !== cur.activeThinking ? { activeThinking: nextActiveThinking } : {}),
      ...(cur.activeModelKey === modelKey && cur.activeChatId
        ? {
            hosts: cur.hosts.map((h) =>
              h.id !== cur.activeHostId
                ? h
                : {
                    ...h,
                    chats: h.chats.map((c) =>
                      c.id === cur.activeChatId
                        ? {
                            ...c,
                            model: formatModelWithThinking(nextProviders, modelKey, nextActiveThinking),
                            thinkingLevel: nextActiveThinking
                          }
                        : c
                    )
                  }
            )
          }
        : {})
    }));
    if (liveTransport.isConnected) {
      void liveTransport
        .rpc<{ providers: PiProviderEntry[] }>({
          method: 'models.update',
          params: { providerId, modelId, patch }
        })
        .then((res) => {
          if (!res.providers?.length) return;
          set((cur) => {
            const activeEntry = resolveModelEntry(res.providers, cur.activeModelKey);
            const clamped = activeEntry
              ? clampThinkingLevel(activeEntry.model.thinkingLevels, cur.activeThinking)
              : cur.activeThinking;
            return {
              providers: res.providers,
              ...(clamped !== cur.activeThinking ? { activeThinking: clamped } : {})
            };
          });
        })
        .catch(() => {});
    }
    s.showToast(patch.resetThinkingLevels ? '已恢复 Pi 默认推理等级' : '模型配置已保存');
  },

  deleteCustomModel: (providerId, modelId) => {
    set((s) => ({
      providers: s.providers.map((p) =>
        p.id === providerId ? { ...p, models: p.models.filter((m) => m.id !== modelId) } : p
      )
    }));
    if (liveTransport.isConnected) {
      void liveTransport.rpc({ method: 'models.deleteCustom', params: { providerId, modelId } }).catch(() => {});
    }
    get().showToast(`已移除自定义模型 ${modelId}`);
  },

  revokeDevice: (deviceId) => {
    const syncActive = get().hostFleetDeviceSync && get().relayFleetSyncEnabled;
    set((s) => ({ trustedDevices: s.trustedDevices.filter((d) => d.id !== deviceId) }));
    if (liveTransport.isConnected) {
      void liveTransport.rpc({ method: 'devices.revoke', params: { deviceId } }).catch(() => {});
    }
    get().showToast(
      syncActive
        ? '已吊销该设备并同步至同 Relay 其他宿主机'
        : '已吊销该设备，Relay 已实时断开连接'
    );
  },

  setHostFleetDeviceSync: async (enabled) => {
    if (!liveTransport.isConnected) {
      get().showToast('请先连接宿主机');
      return false;
    }
    set({ hostFleetSyncSaving: true });
    try {
      const res = await liveTransport.rpc<{
        devices?: TrustedDeviceSummary[];
        fleetDeviceSync?: boolean;
        relayFleetSyncEnabled?: boolean;
      }>({
        method: 'devices.setFleetSync',
        params: { enabled }
      });
      set({
        ...(Array.isArray(res?.devices) ? { trustedDevices: res.devices } : {}),
        hostFleetDeviceSync: res?.fleetDeviceSync !== undefined ? Boolean(res.fleetDeviceSync) : enabled,
        ...(res?.relayFleetSyncEnabled !== undefined
          ? { relayFleetSyncEnabled: Boolean(res.relayFleetSyncEnabled) }
          : {}),
        hostFleetSyncSaving: false
      });
      get().showToast(
        enabled
          ? '已开启同 Relay 信任设备自动同步，其他主机将自动互通'
          : '已关闭本机自动同步，仅信任单独配对的设备'
      );
      return true;
    } catch (err) {
      set({ hostFleetSyncSaving: false });
      get().showToast(`更新同步设置失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  },

  togglePlugin: (key) =>
    set((s) => {
      const next = { ...s.enabledPlugins, [key]: !s.enabledPlugins[key] };
      saveEnabledPlugins(next);
      return { enabledPlugins: next };
    }),

  fetchMagicContextConfig: async () => {
    if (!liveTransport.isConnected) return get().magicContextConfig;
    try {
      const cfg = await liveTransport.rpc<MagicContextConfigResult>({
        method: 'plugins.magicContext.getConfig'
      });
      set({ magicContextConfig: cfg });
      return cfg;
    } catch {
      return get().magicContextConfig;
    }
  },

  updateMagicContextConfig: async (patch) => {
    if (!liveTransport.isConnected) {
      get().showToast('请先连接宿主机后再保存插件配置');
      return null;
    }
    try {
      const cfg = await liveTransport.rpc<MagicContextConfigResult>({
        method: 'plugins.magicContext.updateConfig',
        params: patch
      });
      set({ magicContextConfig: cfg });
      get().showToast('Magic Context 配置已保存');
      return cfg;
    } catch (err) {
      get().showToast(`保存配置失败：${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  },

  fetchPiSettings: async (opts) => {
    const s = get();
    if (!liveTransport.isConnected || s.connectedHostId !== s.activeHostId) {
      return s.piSettings;
    }
    if (!opts?.silent) set({ piSettingsLoading: true });
    try {
      const state = await liveTransport.rpc<PiSettingsState>({ method: 'piSettings.get' });
      set({ piSettings: state, piSettingsLoading: false });
      return state;
    } catch (err) {
      set({ piSettingsLoading: false });
      if (!opts?.silent) {
        get().showToast(`读取 Pi 配置失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return get().piSettings;
    }
  },

  updateGlobalPiSettings: async (profile) => {
    const s = get();
    if (!liveTransport.isConnected || s.connectedHostId !== s.activeHostId) {
      s.showToast('请先连接宿主机后再保存 Pi 配置');
      return null;
    }
    set({ piSettingsSaving: true });
    try {
      const res = await liveTransport.rpc<PiSettingsApplyResult>({
        method: 'piSettings.updateGlobal',
        params: { profile }
      });
      set({ piSettings: res.state, piSettingsSaving: false });
      const syncPart = res.syncedToRelay ? '并同步至所有宿主机' : '（当前直连模式，仅保存在本机）';
      const workerNote =
        res.activeRunningWorkers > 0
          ? `；${res.activeRunningWorkers} 个运行中会话将于本轮结束后生效`
          : res.recycledIdleWorkers > 0
            ? `；已刷新 ${res.recycledIdleWorkers} 个空闲会话`
            : '';
      get().showToast(`已保存全局默认 Pi 配置${syncPart}${workerNote}`);
      return res;
    } catch (err) {
      set({ piSettingsSaving: false });
      get().showToast(`保存全局 Pi 配置失败：${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  },

  updateHostPiOverride: async (overrideEnabled, profile) => {
    const s = get();
    if (!liveTransport.isConnected || s.connectedHostId !== s.activeHostId) {
      s.showToast('请先连接宿主机后再修改本机 Pi 配置');
      return null;
    }
    set({ piSettingsSaving: true });
    try {
      const res = await liveTransport.rpc<PiSettingsApplyResult>({
        method: 'piSettings.updateHostOverride',
        params: { overrideEnabled, ...(profile !== undefined ? { profile } : {}) }
      });
      set({ piSettings: res.state, piSettingsSaving: false });
      const workerNote =
        res.activeRunningWorkers > 0
          ? `（${res.activeRunningWorkers} 个运行中会话将于本轮结束后生效）`
          : res.recycledIdleWorkers > 0
            ? `（已刷新 ${res.recycledIdleWorkers} 个空闲会话）`
            : '';
      get().showToast(
        overrideEnabled
          ? `已应用当前宿主机独立 Pi 配置${workerNote}`
          : `已恢复跟随所有宿主机默认 Pi 配置${workerNote}`
      );
      return res;
    } catch (err) {
      set({ piSettingsSaving: false });
      get().showToast(`保存当前宿主机 Pi 配置失败：${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  },

  addWorkspaceToActiveHost: async (name, dirPath, opts) => {
    const s = get();
    if (!liveTransport.isConnected || s.connectedHostId !== s.activeHostId) {
      s.showToast('请先连接宿主机');
      return null;
    }
    try {
      const res = await liveTransport.rpc<{
        workspace: { id: string; name: string; path: string };
        created?: boolean;
      }>({
        method: 'workspaces.add',
        params: { path: dirPath, name }
      });
      const w = res.workspace;
      const targetPath = workspacePathKey(w.path);
      let existedLocally = false;
      const nextItem: WorkspaceItem = { id: w.id, name: w.name, path: w.path, branch: 'main', files: [] };

      set((cur) => ({
        blankWsId: w.id,
        ...(opts?.openBlankChat ? { activeChatId: null, settingsOpen: false } : {}),
        activeSheet: null,
        hosts: cur.hosts.map((h) => {
          if (h.id !== cur.activeHostId) return h;
          const idx = h.workspaces.findIndex(
            (x) => x.id === w.id || workspacePathKey(x.path) === targetPath
          );
          let nextWorkspaces: WorkspaceItem[];
          if (idx >= 0) {
            existedLocally = true;
            nextWorkspaces = h.workspaces.map((x, i) =>
              i === idx ? { ...x, id: w.id, name: w.name, path: w.path } : x
            );
          } else {
            nextWorkspaces = [...h.workspaces, nextItem];
          }
          const nextDetail = /\d+\s*个工作区/.test(h.detail)
            ? h.detail.replace(/\d+\s*个工作区/, `${nextWorkspaces.length} 个工作区`)
            : h.detail;
          return { ...h, detail: nextDetail, workspaces: nextWorkspaces };
        })
      }));
      if (res.created === false || existedLocally) {
        get().showToast(`工作区「${w.name}」已存在，已选中`);
      } else {
        get().showToast(`已添加工作区「${w.name}」`);
      }
      return nextItem;
    } catch (err) {
      get().showToast(`添加工作区失败：${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  },

  renameWorkspace: async (wsId, name) => {
    const trimmed = name.trim();
    if (!trimmed) {
      get().showToast('工作区名称不能为空');
      return false;
    }
    const s = get();
    if (!liveTransport.isConnected || s.connectedHostId !== s.activeHostId) {
      s.showToast('请先连接宿主机');
      return false;
    }
    try {
      const res = await liveTransport.rpc<{ workspace: { id: string; name: string; path: string } }>({
        method: 'workspaces.rename',
        params: { id: wsId, name: trimmed }
      });
      const updatedName = res.workspace?.name || trimmed;
      set((cur) => ({
        hosts: cur.hosts.map((h) =>
          h.id !== cur.activeHostId
            ? h
            : {
                ...h,
                workspaces: h.workspaces.map((w) => (w.id === wsId ? { ...w, name: updatedName } : w))
              }
        )
      }));
      get().showToast(`已重命名工作区「${updatedName}」`);
      return true;
    } catch (err) {
      get().showToast(`重命名失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  },

  removeWorkspace: async (wsId) => {
    const s = get();
    if (!liveTransport.isConnected || s.connectedHostId !== s.activeHostId) {
      s.showToast('请先连接宿主机');
      return false;
    }
    try {
      await liveTransport.rpc<{ removed: boolean }>({
        method: 'workspaces.remove',
        params: { id: wsId }
      });
      set((cur) => {
        let fallbackWsId = '';
        const hosts = cur.hosts.map((h) => {
          if (h.id !== cur.activeHostId) return h;
          const nextWorkspaces = h.workspaces.filter((w) => w.id !== wsId);
          fallbackWsId = nextWorkspaces[0]?.id ?? '';
          const nextDetail = /\d+\s*个工作区/.test(h.detail)
            ? h.detail.replace(/\d+\s*个工作区/, `${nextWorkspaces.length} 个工作区`)
            : h.detail;
          return { ...h, detail: nextDetail, workspaces: nextWorkspaces };
        });
        return {
          hosts,
          ...(cur.sidebarWorkspaceId === wsId ? { sidebarWorkspaceId: null } : {}),
          ...(cur.blankWsId === wsId ? { blankWsId: fallbackWsId } : {})
        };
      });
      get().showToast('已从列表移除工作区（磁盘目录与历史对话已保留）');
      return true;
    } catch (err) {
      get().showToast(`移除工作区失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  },

  hydrateFromLiveHost: async (hostId, opts) => {
    cancelHydration();
    const version = hydrationSeq;
    const attemptId = opts?.attemptId;
    const stale = () => version !== hydrationSeq || (attemptId !== undefined && attemptId !== connectAttemptSeq);
    const requestedRelayUrl = (opts?.relayUrl || liveTransport.activeRelayUrl || '').trim().replace(/\/+$/, '');
    const uiTracker = {
      added: new Map<string, ExtensionUiRequestItem>(),
      resolved: new Set<string>()
    };
    activeUiHydrateTracker = uiTracker;
    try {
      const [info, wsRes, provRes, devRes, sessRes, cmdRes, mcCfg, uiRes, piSettingsRes] = await Promise.all([
        liveTransport.rpc<{
          hostId: string;
          hostName: string;
          hostSignPub: string;
          platform: string;
          relayUrl?: string;
          titleSummaryModel?: string;
          version?: string;
          buildId?: string;
          autoUpdate?: boolean;
          updateStatus?: HostUpdateStatus;
        }>({
          method: 'host.info'
        }),
        liveTransport.rpc<{ workspaces: Array<{ id: string; name: string; path: string }> }>({
          method: 'workspaces.list'
        }),
        liveTransport.rpc<{
          providers: PiProviderEntry[];
          warnings?: string[];
          defaultModel?: string;
          defaultThinkingLevel?: string;
          enabledModels?: string[];
        }>({
          method: 'providers.list'
        }),
        liveTransport.rpc<{
          devices: TrustedDeviceSummary[];
          fleetDeviceSync?: boolean;
          relayFleetSyncEnabled?: boolean;
        }>({ method: 'devices.list' }),
        liveTransport.rpc<{
          sessions: Array<{
            id: string;
            workspaceId: string;
            title: string;
            updatedAt?: string;
            running?: boolean;
            model?: string;
            thinkingLevel?: string;
            pinned?: boolean;
            archived?: boolean;
            sizeBytes?: number;
          }>;
        }>({
          method: 'sessions.list',
          params: {}
        }),
        liveTransport
          .rpc<{ commands: SlashCommandInfo[] }>({ method: 'commands.list', params: {} })
          .catch(() => ({ commands: [] })),
        liveTransport
          .rpc<MagicContextConfigResult>({ method: 'plugins.magicContext.getConfig' })
          .catch(() => null),
        liveTransport
          .rpc<{ requests?: ExtensionUiRequestItem[] }>({ method: 'extensionUi.list', params: {} })
          .catch(() => ({ requests: [] })),
        liveTransport
          .rpc<PiSettingsState>({ method: 'piSettings.get' })
          .catch(() => null)
      ]);

      if (activeUiHydrateTracker === uiTracker) {
        activeUiHydrateTracker = null;
      }

      if (stale()) {
        return;
      }

      const resolvedHostId = info.hostId || hostId;
      const existingHost = get().hosts.find((h) => h.id === resolvedHostId || h.id === hostId);
      const savedEntry = loadSavedHosts().find((h) => h.hostId === resolvedHostId || h.hostId === hostId);
      const effectiveRelayUrl = (
        requestedRelayUrl ||
        existingHost?.relayUrl ||
        savedEntry?.relayUrl ||
        get().relayUrl
      )
        .trim()
        .replace(/\/+$/, '');

      const seenWsIds = new Set<string>();
      const seenWsPaths = new Set<string>();
      const workspaces: WorkspaceItem[] = [];
      for (const w of wsRes.workspaces || []) {
        const normPath = workspacePathKey(w.path);
        if (seenWsIds.has(w.id) || seenWsPaths.has(normPath)) continue;
        seenWsIds.add(w.id);
        seenWsPaths.add(normPath);
        workspaces.push({
          id: w.id,
          name: w.name,
          path: w.path,
          branch: 'main',
          files: []
        });
      }

      const formatGroup = (iso?: string): string => {
        if (!iso) return '今天';
        const ts = Date.parse(iso);
        if (!Number.isFinite(ts)) return '今天';
        const now = new Date();
        const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        if (ts >= startToday) return '今天';
        if (ts >= startToday - 86_400_000) return '昨天';
        if (ts >= startToday - 7 * 86_400_000) return '近 7 天';
        return '更早';
      };

      const providers = provRes.providers || [];
      const firstPinned = providers
        .filter((p) => p.authType !== 'none')
        .flatMap((p) => p.models.filter((m) => m.pinned).map((m) => `${p.id}/${m.id}`))[0];
      const nextDefault = provRes.defaultModel || firstPinned || '';

      const chats: ChatItem[] = (sessRes.sessions || []).map((sess) => {
        const resolved = sess.model ? resolveModelEntry(providers, sess.model) : null;
        const chatModelKey = resolved?.key || (sess.model?.includes('/') ? sess.model : undefined);
        const chatThinking = resolved
          ? clampThinkingLevel(resolved.model.thinkingLevels, sess.thinkingLevel || provRes.defaultThinkingLevel)
          : sess.thinkingLevel;
        const chatModelLabel = resolved
          ? formatModelWithThinking(providers, resolved.key, chatThinking)
          : sess.model || 'Pi RPC';
        return {
          id: sess.id,
          wsId: sess.workspaceId || workspaces[0]?.id || '',
          group: formatGroup(sess.updatedAt),
          title: sess.title || sess.id,
          status: sess.running ? 'running' : 'idle',
          unread: false,
          model: chatModelLabel,
          ...(chatModelKey ? { modelKey: chatModelKey } : {}),
          ...(chatThinking ? { thinkingLevel: chatThinking } : {}),
          loaded: false,
          pinned: Boolean(sess.pinned),
          archived: Boolean(sess.archived),
          updatedAt: sess.updatedAt,
          sizeBytes: sess.sizeBytes,
          turns: [],
          queuedMsg: null
        };
      });

      // Merge active pending extension UI requests from Host with any live arrivals during hydrate,
      // excluding any resolved during hydrate or belonging to sessions no longer present on Host
      const mergedUiMap = new Map<string, ExtensionUiRequestItem>();
      for (const req of uiRes?.requests ?? []) {
        if (!req?.sessionId || !req?.requestId) continue;
        const k = uiRequestKey(req.sessionId, req.requestId);
        if (uiTracker.resolved.has(k)) continue;
        mergedUiMap.set(k, req);
      }
      for (const [k, req] of uiTracker.added.entries()) {
        if (uiTracker.resolved.has(k)) continue;
        if (!mergedUiMap.has(k)) {
          mergedUiMap.set(k, req);
        }
      }
      const restoredUiRequests = [...mergedUiMap.values()];

      const liveHost: HostItem = {
        id: resolvedHostId,
        name: info.hostName || hostId,
        hostSignPub: info.hostSignPub,
        relayUrl: effectiveRelayUrl,
        status: 'online',
        shortStatus: '在线',
        detail: `${info.platform || 'linux'} · ${workspaces.length} 个工作区`,
        workspaces,
        chats
      };

      const hostHasMagicContext = Boolean(
        mcCfg?.installed || (cmdRes.commands || []).some((c) => c.name === '/ctx-status')
      );

      let resumedChatId: string | null = null;
      let resumedPrevChat: ChatItem | null = null;
      earlySessionEvents.clear();
      resyncingSessions.clear();
      pendingCreateControls.clear();
      clearPendingStreamDeltas();
      set((s) => {
        const others = s.hosts.filter((h) => h.id !== liveHost.id);
        const prevHost = s.hosts.find((h) => h.id === liveHost.id);
        const nextEnabledPlugins =
          hostHasMagicContext && !hasSavedPluginPref('magicContext')
            ? { ...s.enabledPlugins, magicContext: true }
            : s.enabledPlugins;
        const canKeepActive =
          s.activeHostId === liveHost.id &&
          s.activeChatId &&
          !isPendingChatId(s.activeChatId) &&
          chats.some((c) => c.id === s.activeChatId && !c.archived);
        resumedChatId = canKeepActive ? s.activeChatId : null;
        if (resumedChatId && prevHost) {
          const prev = prevHost.chats.find((c) => c.id === resumedChatId);
          if (prev?.loaded) {
            resumedPrevChat = prev;
          }
        }
        const mergedChats = resumedPrevChat
          ? chats.map((c) =>
              c.id === resumedPrevChat!.id
                ? {
                    ...c,
                    loaded: true,
                    turns: resumedPrevChat!.turns,
                    compactionCount: resumedPrevChat!.compactionCount,
                    hasOlderTurns: resumedPrevChat!.hasOlderTurns,
                    oldestEntryIndex: resumedPrevChat!.oldestEntryIndex,
                    hasNewerTurns: resumedPrevChat!.hasNewerTurns,
                    newestEntryIndex: resumedPrevChat!.newestEntryIndex,
                    totalTurns: resumedPrevChat!.totalTurns,
                    awaitingRemoteTurn: resumedPrevChat!.awaitingRemoteTurn ||
                      (resumedPrevChat!.status === 'idle' && c.status === 'running'),
                    lastEventSeq: resumedPrevChat!.lastEventSeq,
                    lastEventStreamId: resumedPrevChat!.lastEventStreamId,
                    seenStreamIds: resumedPrevChat!.seenStreamIds
                  }
                : c
            )
          : chats;
        const mergedLiveHost: HostItem = { ...liveHost, chats: mergedChats };
        const resumedChat = resumedChatId ? mergedChats.find((c) => c.id === resumedChatId) : undefined;
        const nextActiveModelKey = resumedChat?.modelKey || nextDefault;
        const activeEntry = resolveModelEntry(providers, nextActiveModelKey);
        const nextActiveThinking = activeEntry
          ? clampThinkingLevel(
              activeEntry.model.thinkingLevels,
              resumedChat?.thinkingLevel || provRes.defaultThinkingLevel || s.activeThinking
            )
          : provRes.defaultThinkingLevel || s.activeThinking;
        const nextSidebarWs =
          s.activeHostId === liveHost.id &&
          s.sidebarWorkspaceId &&
          workspaces.some((w) => w.id === s.sidebarWorkspaceId)
            ? s.sidebarWorkspaceId
            : null;
        const nextBlankWs =
          s.activeHostId === liveHost.id && s.blankWsId && workspaces.some((w) => w.id === s.blankWsId)
            ? s.blankWsId
            : workspaces[0]?.id ?? '';
        return {
          connectedHostId: liveHost.id,
          activeHostId: liveHost.id,
          activeChatId: resumedChatId,
          pendingUiRequests: restoredUiRequests,
          blankWsId: nextBlankWs,
          sidebarWorkspaceId: nextSidebarWs,
          hosts: [mergedLiveHost, ...others],
          providers,
          providerWarnings: provRes.warnings ?? [],
          defaultModelKey: nextDefault,
          activeModelKey: activeEntry?.key || nextActiveModelKey,
          activeThinking: nextActiveThinking,
          titleSummaryModel: info.titleSummaryModel || '',
          trustedDevices: devRes.devices || [],
          hostFleetDeviceSync: devRes.fleetDeviceSync !== false,
          relayFleetSyncEnabled: devRes.relayFleetSyncEnabled !== false,
          hostCommands: cmdRes.commands || [],
          enabledPlugins: nextEnabledPlugins,
          magicContextConfig: mcCfg,
          piSettings: piSettingsRes,
          hostUpdate: info.updateStatus ?? null,
          settingsOpen: false
        };
      });

      const saved = savePairedHost({
        hostId: liveHost.id,
        hostName: liveHost.name,
        hostSignPub: info.hostSignPub,
        relayUrl: effectiveRelayUrl
      });

      if (resumedChatId) void loadHistory(resumedChatId, 'resume');

      if (saved && provRes.warnings?.length) {
        get().showToast('已连接，部分 Pi 配置读取失败，请查看「模型」设置');
        return;
      }
      get().showToast(saved
        ? `已连接宿主机「${liveHost.name}」（${workspaces.length} 个工作区）`
        : '宿主机已连接，但绑定保存失败，请检查浏览器存储');
    } catch (err) {
      if (activeUiHydrateTracker === uiTracker) {
        activeUiHydrateTracker = null;
      }
      if (stale()) {
        return;
      }
      const retry = opts?.retry ?? 0;
      if (retry === 0) get().showToast(`拉取宿主机数据失败：${err instanceof Error ? err.message : String(err)}`);
      if (attemptId !== undefined && liveTransport.isConnected) {
        hydrationTimer = setTimeout(() => {
          if (stale() || !liveTransport.isConnected) return;
          void get().hydrateFromLiveHost(hostId, { ...opts, retry: retry + 1 });
        }, Math.min(30_000, 1000 * 2 ** Math.min(retry, 5)));
      }
    }
  },

  handleLiveHostEvent: (msg) => {
    if (msg.type === 'host_update_status') {
      const prev = get().hostUpdate;
      set({ hostUpdate: msg.status });
      if (msg.status.state === 'restarting' && prev?.state !== 'restarting') {
        const ver = msg.status.stagedVersion || msg.status.availableVersion || '';
        get().showToast(`宿主机正在更新至 ${ver ? `v${ver}` : '新版本'} 并重启，稍后将自动重连…`);
      }
      return;
    }
    if (msg.type === 'pi_settings_updated') {
      set({ piSettings: msg.state });
      return;
    }
    if (msg.type === 'devices_updated') {
      set({
        trustedDevices: msg.devices || [],
        hostFleetDeviceSync: msg.fleetDeviceSync !== false,
        relayFleetSyncEnabled: msg.relayFleetSyncEnabled !== false
      });
      return;
    }
    if (msg.type === 'extension_ui_request') {
      const item: ExtensionUiRequestItem = {
        sessionId: msg.sessionId,
        requestId: msg.requestId,
        kind: msg.kind,
        payload: msg.payload
      };
      const k = uiRequestKey(msg.sessionId, msg.requestId);
      if (activeUiHydrateTracker) {
        activeUiHydrateTracker.resolved.delete(k);
        activeUiHydrateTracker.added.set(k, item);
      }
      set((s) => {
        if (s.pendingUiRequests.some((r) => r.sessionId === msg.sessionId && r.requestId === msg.requestId)) {
          return s;
        }
        return {
          pendingUiRequests: [...s.pendingUiRequests, item]
        };
      });
      return;
    }
    if (msg.type === 'ui_request_resolved') {
      const k = uiRequestKey(msg.sessionId, msg.requestId);
      if (activeUiHydrateTracker) {
        activeUiHydrateTracker.added.delete(k);
        activeUiHydrateTracker.resolved.add(k);
      }
      set((s) => ({
        pendingUiRequests: s.pendingUiRequests.filter(
          (r) => !(r.sessionId === msg.sessionId && r.requestId === msg.requestId)
        )
      }));
      return;
    }
    if (msg.type !== 'session_event') return;
    const ev = msg.event;
    const evType = String(ev.type || '');
    const sessionId = msg.sessionId;
    const evSeq = typeof msg.seq === 'number' && Number.isFinite(msg.seq) ? msg.seq : 0;
    const evStreamId = typeof msg.streamId === 'string' && msg.streamId.trim() ? msg.streamId.trim() : undefined;
    const connectedId = get().connectedHostId;
    if (!connectedId) return;

    if (evType === 'extension_notify' && typeof ev.message === 'string') {
      get().showToast(ev.message);
      return;
    }

    // Buffer early events for sessions whose sessions.create RPC has not yet returned
    const connectedHost = get().hosts.find((h) => h.id === connectedId);
    const exactChat = streamChat(connectedHost, sessionId);
    if (!exactChat) {
      if (evType !== 'session_deleted') {
        bufferEarlySessionEvent(msg);
      }
      return;
    }

    if (evType === 'session_rewound') {
      if (pendingRewinds.get(sessionOperationKey(connectedId, sessionId)) === 'waiting') return;
      clearPendingStreamDeltas(sessionId);
      earlySessionEvents.delete(sessionId);
      resyncingSessions.delete(sessionId);
      set(s => ({
        hosts: s.hosts.map(h => h.id !== connectedId ? h : {
          ...h,
          chats: h.chats.map(c => c.id !== sessionId ? c : {
            ...c, status: 'idle', loaded: false, turns: [], queuedMsg: null, awaitingRemoteTurn: undefined,
            historyRequest: undefined, historyError: undefined,
            hasOlderTurns: undefined, oldestEntryIndex: undefined, loadingOlderTurns: false,
            hasNewerTurns: undefined, newestEntryIndex: undefined, loadingNewerTurns: false,
            totalTurns: typeof ev.remainingTurns === 'number' ? ev.remainingTurns : undefined,
            lastEventSeq: undefined, lastEventStreamId: undefined,
            seenStreamIds: c.lastEventStreamId
              ? [...(c.seenStreamIds || []), c.lastEventStreamId].slice(-MAX_SEEN_STREAM_IDS) : c.seenStreamIds
          })
        })
      }));
      if (get().activeHostId === connectedId && get().activeChatId === sessionId) void loadHistory(sessionId, 'open');
      return;
    }

    // If an overflow resync is in flight for this session, queue live events with bounded secondary-overflow tracking
    if (evType !== 'session_deleted' && resyncingSessions.has(sessionId)) {
      const st = resyncingSessions.get(sessionId)!;
      if (evStreamId && exactChat.seenStreamIds?.includes(evStreamId)) {
        return;
      }
      if (evStreamId && st.streamId && evStreamId !== st.streamId) {
        st.events = [];
        st.overflowed = false;
        st.maxObservedSeq = 0;
        st.lastTerminalEvent = undefined;
        st.streamId = evStreamId;
      } else if (evStreamId && !st.streamId) {
        st.streamId = evStreamId;
      }
      if (evSeq > 0) {
        if (evSeq <= st.maxObservedSeq) return;
        st.maxObservedSeq = evSeq;
      }
      if (st.events.length < MAX_EARLY_EVENTS_PER_SESSION) {
        st.events.push(msg);
      } else {
        st.overflowed = true;
        if (isTerminalSessionEvent(ev)) {
          st.lastTerminalEvent = msg;
        }
      }
      return;
    }

    if (evType === 'session_deleted') {
      setComposerDraft(connectedId, sessionId, '');
      earlySessionEvents.delete(sessionId);
      resyncingSessions.delete(sessionId);
      clearPendingStreamDeltas(sessionId);
      set((s) => ({
        activeChatId: s.activeChatId === sessionId ? null : s.activeChatId,
        pendingUiRequests: s.pendingUiRequests.filter((r) => r.sessionId !== sessionId),
        hosts: s.hosts.map((h) =>
          h.id !== connectedId
            ? h
            : {
                ...h,
                chats: h.chats.filter((c) => c.id !== sessionId)
              }
        )
      }));
      return;
    }

    // Coalesce high-frequency streaming deltas into at most one Zustand commit per animation frame
    let deltaKind: 'reply' | 'thinking' | null = null;
    let deltaText = '';
    if (evType === 'message_update') {
      const ame = ev.assistantMessageEvent as { type?: string; delta?: string } | undefined;
      if (ame?.type === 'text_delta' && typeof ame.delta === 'string') {
        deltaKind = 'reply';
        deltaText = ame.delta;
      } else if (ame?.type === 'thinking_delta' && typeof ame.delta === 'string') {
        deltaKind = 'thinking';
        deltaText = ame.delta;
      }
    } else if (evType === 'message_delta' && typeof ev.delta === 'string') {
      deltaKind = 'reply';
      deltaText = ev.delta;
    }

    if (deltaKind && typeof requestAnimationFrame === 'function') {
      const key = `${connectedId}::${sessionId}`;
      let pending = pendingStreamDeltas.get(key);
      if (pending && evStreamId && pending.streamId && evStreamId !== pending.streamId) {
        flushPendingStreamDeltas(sessionId);
        pending = undefined;
      }
      if (pending) {
        if (evSeq > 0 && pending.maxSeq > 0 && evSeq <= pending.maxSeq) {
          return;
        }
        if (deltaKind === 'reply') pending.replyDelta += deltaText;
        else pending.thinkingDelta += deltaText;
        if (evSeq > pending.maxSeq) pending.maxSeq = evSeq;
        if (evStreamId && !pending.streamId) pending.streamId = evStreamId;
      } else {
        const seqEvalDelta = evaluateStreamSeq(exactChat, evSeq, evStreamId);
        if (!seqEvalDelta.accept) {
          return;
        }
        pendingStreamDeltas.set(key, {
          hostId: connectedId,
          sessionId,
          replyDelta: deltaKind === 'reply' ? deltaText : '',
          thinkingDelta: deltaKind === 'thinking' ? deltaText : '',
          firstTokenAt: Date.now(),
          maxSeq: evSeq,
          streamId: evStreamId
        });
      }
      scheduleStreamDeltaFlush();
      return;
    }

    // Flush any buffered streaming deltas before applying non-delta events to preserve strict ordering
    flushPendingStreamDeltas(sessionId);
    const freshChat = streamChat(get().hosts.find(h => h.id === connectedId), sessionId);
    if (!freshChat) return;

    // Deduplicate sequenced events scoped to worker stream instance (C1)
    const seqEval = evaluateStreamSeq(freshChat, evSeq, evStreamId);
    if (!seqEval.accept) {
      return;
    }
    const seqPatch = seqEval.patch;

    // A prompt sent by a second device has no optimistic user turn here.
    // Never append its deltas to the last completed reply. Pi normally sends
    // message_start(user). Older workers may only send deltas, so refresh
    // the visible tail once on completion and invalidate background caches.
    if (freshChat.awaitingRemoteTurn && isTerminalSessionEvent(ev)) {
      const active = get().activeHostId === connectedId && get().activeChatId === sessionId;
      const history = freshChat.hasNewerTurns;
      set(s => ({
        hosts: s.hosts.map(h => h.id !== connectedId ? h : {
          ...h, chats: h.chats.map(c => c !== freshChat ? c : {
            ...c, ...seqPatch, status: 'idle', queuedMsg: null, awaitingRemoteTurn: undefined,
            ...(!history ? {
              loaded: false, turns: active ? c.turns : [], historyRequest: undefined,
              loadingOlderTurns: false, loadingNewerTurns: false
            } : {})
          })
        })
      }));
      if (active && !history) void loadHistory(sessionId, 'open');
      return;
    }

    if (evType === 'session_renamed' && typeof ev.title === 'string' && ev.title.trim()) {
      const nextTitle = ev.title.trim();
      set((s) => ({
        hosts: s.hosts.map((h) =>
          h.id !== connectedId
            ? h
            : {
                ...h,
                chats: h.chats.map((c) => (c.id === sessionId ? { ...c, ...seqPatch, title: nextTitle } : c))
              }
        )
      }));
      return;
    }

    if (evType === 'session_meta_updated') {
      const pinned = Boolean(ev.pinned);
      const archived = Boolean(ev.archived);
      set((s) => ({
        activeChatId: archived && s.activeHostId === connectedId && s.activeChatId === sessionId ? null : s.activeChatId,
        hosts: s.hosts.map((h) =>
          h.id !== connectedId
            ? h
            : {
                ...h,
                chats: h.chats.map((c) => (c.id === sessionId ? { ...c, ...seqPatch, pinned, archived } : c))
              }
        )
      }));
      return;
    }

    set((s) => ({
      hosts: s.hosts.map((h) => {
        if (h.id !== connectedId) return h;
        return {
          ...h,
          chats: h.chats.map((c) => {
            if (c.id !== sessionId) return c;
            const innerEval = evaluateStreamSeq(c, evSeq, evStreamId);
            if (!innerEval.accept) {
              return c;
            }
            const nextSeqPatch = innerEval.patch;
            if (evType === 'agent_start' && c.status !== 'running') {
              return { ...c, ...nextSeqPatch, status: 'running', awaitingRemoteTurn: true,
                unread: c.unread || s.activeChatId !== sessionId };
            }
            const msg = evType === 'message_start' ? ev.message as Record<string, unknown> | undefined : undefined;
            if (msg?.role === 'user' && c.loaded && !c.hasNewerTurns && c.status === 'running') {
              const text = extractTextContent(msg.content).text;
              const tail = c.turns.at(-1);
              // Local prompts already own a turn. A queued prompt may arrive
              // within the same agent run, after the preceding reply.
              if (text && (c.awaitingRemoteTurn || tail?.reply || tail?.steps.length ||
                  (c.queuedMsg === text && tail?.userText !== text))) {
                const turn: ChatTurn = {
                  id: `t-${Date.now().toString(36)}-live-${++liveTurnSeq}`, userText: text,
                  steps: [], reply: '', stats: '', startedAt: Date.now(), changedFiles: []
                };
                return { ...c, ...nextSeqPatch, awaitingRemoteTurn: undefined,
                  queuedMsg: c.queuedMsg === text ? null : c.queuedMsg,
                  totalTurns: c.totalTurns === undefined ? undefined : c.totalTurns + 1,
                  turns: [...c.turns, turn] };
              }
            }
            // When lower turns are reclaimed while reading history, c.turns.at(-1) is an
            // older historical turn — keep status/compaction/seq accurate without mutating it.
            if (c.awaitingRemoteTurn || c.hasNewerTurns || !c.turns.length) {
              if (isTerminalSessionEvent(ev)) {
                return { ...c, ...nextSeqPatch, id: sessionId, status: 'idle', queuedMsg: null };
              }
              if (evType === 'auto_compaction_end' && !ev.aborted) {
                return { ...c, ...nextSeqPatch, id: sessionId, compactionCount: (c.compactionCount ?? 0) + 1 };
              }
              return Object.keys(nextSeqPatch).length > 0 ? { ...c, ...nextSeqPatch } : c;
            }
            const turns = c.turns.length > 0 ? [...c.turns] : [];
            const last = turns[turns.length - 1];
            if (!last) return Object.keys(nextSeqPatch).length > 0 ? { ...c, ...nextSeqPatch } : c;

            if (msg?.role === 'assistant' && c.status === 'running') {
              turns[turns.length - 1] = {
                ...last,
                streamingStart: { reply: last.reply.length, thinking: last.thinking?.length ?? 0 },
                pendingModelError: undefined
              };
              return { ...c, ...nextSeqPatch, turns };
            }

            if (deltaKind === 'reply') {
              const hasRunningStep = last.steps.some((st) => st.running);
              turns[turns.length - 1] = {
                ...last,
                firstTokenAt: last.firstTokenAt ?? Date.now(),
                ...(hasRunningStep ? { steps: last.steps.map((st) => (st.running ? { ...st, running: false } : st)) } : {}),
                reply: `${last.reply}${deltaText}`
              };
              return { ...c, ...nextSeqPatch, id: sessionId, turns };
            }

            if (deltaKind === 'thinking') {
              turns[turns.length - 1] = {
                ...last,
                firstTokenAt: last.firstTokenAt ?? Date.now(),
                thinking: `${last.thinking || ''}${deltaText}`
              };
              return { ...c, ...nextSeqPatch, id: sessionId, turns };
            }

            if (evType === 'tool_execution_start') {
              const toolName = String(ev.toolName || ev.name || 'tool');
              const rawCallId = ev.toolCallId ?? ev.callId ?? ev.id;
              const toolCallId = typeof rawCallId === 'string' && rawCallId.trim() ? rawCallId.trim() : undefined;
              const summary = summarizeToolArgs(toolName, ev.args ?? ev.arguments ?? ev.input);
              if (toolCallId && last.steps.some((st) => st.toolCallId === toolCallId)) {
                return Object.keys(nextSeqPatch).length > 0 ? { ...c, ...nextSeqPatch } : c;
              }
              turns[turns.length - 1] = {
                ...last,
                steps: [
                  ...last.steps,
                  {
                    kind: classifyToolKind(toolName),
                    toolName,
                    ...(toolCallId ? { toolCallId } : {}),
                    text: summary.label,
                    detail: summary.detail,
                    ...(summary.diff ? { diff: summary.diff } : {}),
                    ...(summary.filePath ? { filePath: summary.filePath } : {}),
                    running: true,
                    startedAt: Date.now()
                  }
                ]
              };
              return { ...c, ...nextSeqPatch, id: sessionId, turns };
            }

            if (evType === 'tool_execution_end') {
              const isError = Boolean(ev.isError);
              const rawCallId = ev.toolCallId ?? ev.callId ?? ev.id;
              const toolCallId = typeof rawCallId === 'string' && rawCallId.trim() ? rawCallId.trim() : undefined;
              const toolName =
                typeof ev.toolName === 'string'
                  ? ev.toolName
                  : typeof ev.name === 'string'
                    ? ev.name
                    : undefined;
              const rawRes = ev.result;
              let outText = '';
              if (typeof rawRes === 'string') outText = rawRes;
              else if (rawRes && typeof rawRes === 'object') {
                const resObj = rawRes as { content?: unknown };
                outText = resObj.content ? extractTextContent(resObj.content).text : JSON.stringify(rawRes, null, 2);
              }
              const trimmedOut = outText.trim().slice(0, 1200);
              const nextSteps = [...last.steps];
              const idx = findMatchingStepIndex(nextSteps, toolCallId, toolName, true);
              if (idx >= 0) {
                const prev = nextSteps[idx]!;
                if (prev.resultApplied) {
                  return Object.keys(nextSeqPatch).length > 0 ? { ...c, ...nextSeqPatch } : c;
                }
                nextSteps[idx] = {
                  ...prev,
                  running: false,
                  resultApplied: true,
                  isError,
                  ...(prev.startedAt ? { durationMs: Math.max(1, Date.now() - prev.startedAt) } : {}),
                  ...(trimmedOut
                    ? { detail: prev.detail ? `${prev.detail}\n\n--- 输出 ---\n${trimmedOut}` : trimmedOut }
                    : {})
                };
              }
              turns[turns.length - 1] = {
                ...last,
                steps: nextSteps,
                changedFiles: deriveChangedFilesFromSteps(nextSteps)
              };
              return { ...c, ...nextSeqPatch, id: sessionId, turns };
            }

            if (evType === 'agent_error') {
              const errText = String(ev.error || 'Pi 进程执行出错');
              turns[turns.length - 1] = {
                ...last,
                steps: last.steps.map((st) => ({ ...st, running: false })),
                reply: last.reply ? `${last.reply}\n\n> **错误**：\`${errText}\`` : `> **宿主机 Pi 错误**\n>\n> \`${errText}\``,
                stats: '执行出错'
              };
              return { ...c, ...nextSeqPatch, id: sessionId, status: 'idle', queuedMsg: null, turns };
            }

            if ((evType === 'agent_end' || evType === 'auto_compaction_end') && ev.willRetry === true && !ev.aborted) {
              // Discard only the interrupted assistant message. Earlier text
              // and completed tools in this turn belong to the successful run.
              const start = last.streamingStart;
              turns[turns.length - 1] = {
                ...last, streamingStart: undefined, pendingModelError: undefined,
                ...(start ? {
                  reply: last.reply.slice(0, start.reply),
                  thinking: last.thinking?.slice(0, start.thinking) || undefined
                } : {})
              };
              return {
                ...c, ...nextSeqPatch, status: 'running', turns,
                ...(evType === 'auto_compaction_end' ? { compactionCount: (c.compactionCount ?? 0) + 1 } : {})
              };
            }
            if (evType === 'agent_end' || isTerminalSessionEvent(ev)) {
              const msgs = Array.isArray(ev.messages) ? (ev.messages as Array<Record<string, unknown>>) : [];
              const settled = isTerminalSessionEvent(ev);
              const lastAsst = [...msgs].reverse().find((m) => m?.role === 'assistant');
              const errMsg = lastAsst?.stopReason === 'error' && typeof lastAsst.errorMessage === 'string'
                ? lastAsst.errorMessage
                : evType === 'auto_retry_end' && typeof ev.finalError === 'string' ? ev.finalError
                : evType === 'agent_settled' && !ev.aborted ? last.pendingModelError : undefined;
              const parsedUsage = parseRawUsage(lastAsst?.usage);
              const originTs = last.firstTokenAt ?? last.startedAt;
              const durationMs = originTs ? Math.max(100, Date.now() - originTs) : undefined;
              const tps =
                parsedUsage && parsedUsage.output > 0 && durationMs
                  ? Number((parsedUsage.output / (durationMs / 1000)).toFixed(1))
                  : undefined;

              let reply = last.reply;
              let stats = last.stats;

              if (errMsg && settled && last.stats !== '调用失败') {
                reply = reply ? `${reply}\n\n> **模型调用失败**：\`${errMsg}\`` : `> **模型调用失败**\n>\n> \`${errMsg}\``;
                stats = '调用失败';
              } else if (parsedUsage) {
                stats = `${parsedUsage.input} in · ${parsedUsage.output} out${tps ? ` · ${tps} tok/s` : ''}`;
              }

              turns[turns.length - 1] = {
                ...last,
                streamingStart: settled ? undefined : last.streamingStart,
                pendingModelError: settled ? undefined : errMsg,
                steps: last.steps.map((st) => ({ ...st, running: false })),
                reply,
                stats,
                ...(parsedUsage ? { usage: parsedUsage } : {}),
                ...(durationMs ? { durationMs } : {}),
                ...(tps ? { tps } : {})
              };
              return {
                ...c, ...nextSeqPatch, turns,
                ...(settled ? { status: 'idle' as const, queuedMsg: null } : {})
              };
            }

            if (evType === 'auto_compaction_end' && !ev.aborted) {
              return { ...c, ...nextSeqPatch, id: sessionId, compactionCount: (c.compactionCount ?? 0) + 1 };
            }

            return Object.keys(nextSeqPatch).length > 0 ? { ...c, ...nextSeqPatch } : c;
          })
        };
      })
    }));
    if (isTerminalSessionEvent(ev) && evType !== 'agent_error' && !ev.aborted) {
      void trimSettledHistory(connectedId, sessionId);
    }
  }
}));

const checkingLiveTails = new Set<string>();

// Optimistic turns do not have disk offsets. Obtain a small list of persisted
// ranges before releasing a prefix. This is intentionally off the delta path.
async function trimSettledHistory(hostId: string, chatId: string) {
  const { getState, setState } = useAppStore;
  const generation = hydrationSeq;
  const state = getState();
  const host = state.hosts.find(h => h.id === hostId);
  if (!host || !currentHostConnection(hostId, generation)) return;
  if (state.activeChatId !== chatId) {
    const chats = trimInactiveHistories(host.chats, state.activeChatId, state.pendingUiRequests);
    if (chats !== host.chats) setState({ hosts: state.hosts.map(h => h === host ? { ...h, chats } : h) });
    return;
  }
  const chat = host.chats.find(c => c.id === chatId);
  if (!chat?.loaded || chat.totalTurns === undefined || chat.status !== 'idle' || chat.queuedMsg ||
      chat.historyRequest || chat.hasNewerTurns || chat.turns.length < 2 || isPendingChatId(chatId)) return;
  const keep = liveTailSize(chat.turns);
  if (keep >= chat.turns.length) return;
  const key = sessionOperationKey(hostId, chatId);
  if (pendingRewinds.has(key) || checkingLiveTails.has(key)) return;
  checkingLiveTails.add(key);
  try {
    const page = await liveTransport.rpc<HistorySnapshot>({
      method: 'sessions.get',
      params: { sessionId: chatId, tailTurns: keep, rangesOnly: true, compactToolResults: true,
        maxEntries: DEFAULT_SESSION_PAGE_ENTRIES }
    });
    const ranges = page.turnRanges;
    if (!currentHostConnection(hostId, generation) || pendingRewinds.has(key) ||
        page.running || page.hasNewer || !page.hasMore || page.totalTurns !== chat.totalTurns ||
        !ranges?.length || ranges.length > keep || !page.startEntryIndex ||
        page.startEntryIndex !== ranges[0]?.start) return;
    const retained = chat.turns.slice(-ranges.length);
    if (retained.some((t, i) => t.userEntryId && ranges[i]?.userEntryId && t.userEntryId !== ranges[i]?.userEntryId)) return;
    const turns = retained.map((t, i) => {
      const range = ranges[i]!;
      return { ...t, userEntryId: t.userEntryId ?? range.userEntryId, entryStart: range.start, entryEnd: range.end };
    });
    const now = getState();
    const current = now.hosts.find(h => h.id === hostId)?.chats.find(c => c.id === chatId);
    if (now.activeChatId !== chatId || current?.turns !== chat.turns || current.status !== 'idle' ||
        current.historyRequest || current.hasNewerTurns || current.queuedMsg) return;
    setState({
      hosts: now.hosts.map(h => h.id !== hostId ? h : {
        ...h,
        chats: h.chats.map(c => c !== current ? c : {
          ...c, turns, oldestEntryIndex: page.startEntryIndex, hasOlderTurns: true
        })
      })
    });
  } catch {
    // On disconnect, an older host, or an incomplete write, retain the local
    // turns and check again at the next terminal event.
  } finally {
    checkingLiveTails.delete(key);
  }
}

function cancelScheduledStreamDeltaFlush(): void {
  if (streamDeltaRafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(streamDeltaRafId);
    streamDeltaRafId = null;
  }
  if (streamDeltaTimerId !== null) {
    clearTimeout(streamDeltaTimerId);
    streamDeltaTimerId = null;
  }
}

function clearPendingStreamDeltas(sessionId?: string): void {
  if (!sessionId) {
    pendingStreamDeltas.clear();
    cancelScheduledStreamDeltaFlush();
    return;
  }
  for (const [key, item] of pendingStreamDeltas) {
    if (item.sessionId === sessionId) {
      pendingStreamDeltas.delete(key);
    }
  }
  if (pendingStreamDeltas.size === 0) {
    cancelScheduledStreamDeltaFlush();
  }
}

export function flushPendingStreamDeltas(sessionId?: string): void {
  if (pendingStreamDeltas.size === 0) return;
  const batch: PendingStreamDelta[] = [];
  if (sessionId) {
    for (const [key, item] of pendingStreamDeltas) {
      if (item.sessionId === sessionId) {
        batch.push(item);
        pendingStreamDeltas.delete(key);
      }
    }
  } else {
    for (const item of pendingStreamDeltas.values()) {
      batch.push(item);
    }
    pendingStreamDeltas.clear();
  }
  if (pendingStreamDeltas.size === 0) {
    cancelScheduledStreamDeltaFlush();
  }
  if (batch.length === 0) return;

  const byHost = new Map<string, Map<string, PendingStreamDelta>>();
  for (const item of batch) {
    let hostMap = byHost.get(item.hostId);
    if (!hostMap) {
      hostMap = new Map();
      byHost.set(item.hostId, hostMap);
    }
    hostMap.set(item.sessionId, item);
  }

  useAppStore.setState((s) => ({
    hosts: s.hosts.map((h) => {
      const hostDeltas = byHost.get(h.id);
      if (!hostDeltas) return h;
      let nextChats: ChatItem[] | undefined;
      for (const d of hostDeltas.values()) {
        const index = streamChatIndex(h.chats, d.sessionId);
        const c = h.chats[index];
        if (!c) continue;
        const innerEval = evaluateStreamSeq(c, d.maxSeq, d.streamId);
        if (!innerEval.accept) continue;
        const last = c.turns.at(-1);
        if (!last || c.awaitingRemoteTurn || c.hasNewerTurns) {
          if (Object.keys(innerEval.patch).length === 0) continue;
          nextChats ??= h.chats.slice();
          nextChats[index] = { ...c, ...innerEval.patch };
          continue;
        }
        const turns = [...c.turns];
        const hasRunningStep = d.replyDelta.length > 0 && last.steps.some((st) => st.running);
        turns[turns.length - 1] = {
          ...last,
          firstTokenAt: last.firstTokenAt ?? d.firstTokenAt,
          ...(hasRunningStep ? { steps: last.steps.map((st) => (st.running ? { ...st, running: false } : st)) } : {}),
          ...(d.replyDelta ? { reply: `${last.reply}${d.replyDelta}` } : {}),
          ...(d.thinkingDelta ? { thinking: `${last.thinking || ''}${d.thinkingDelta}` } : {})
        };
        nextChats ??= h.chats.slice();
        nextChats[index] = { ...c, ...innerEval.patch, turns };
      }
      return nextChats ? { ...h, chats: nextChats } : h;
    })
  }));
}

function scheduleStreamDeltaFlush(): void {
  if (streamDeltaRafId !== null || streamDeltaTimerId !== null) return;
  if (typeof requestAnimationFrame === 'function') {
    streamDeltaRafId = requestAnimationFrame(() => {
      streamDeltaRafId = null;
      if (streamDeltaTimerId !== null) {
        clearTimeout(streamDeltaTimerId);
        streamDeltaTimerId = null;
      }
      flushPendingStreamDeltas();
    });
  }
  // Backup timer in case browser tab is backgrounded and pauses rAF
  streamDeltaTimerId = setTimeout(() => {
    streamDeltaTimerId = null;
    if (streamDeltaRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(streamDeltaRafId);
      streamDeltaRafId = null;
    }
    flushPendingStreamDeltas();
  }, 32);
}
