import { originalPrompt } from './session-references.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { cliCommand, findExecutable, piCommandCapabilities } from './cli-command.js';
import { containsPath, workerPath, workspaceLookup } from './workspace/paths.js';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { piAgentDir } from './pi-directories.js';
import { encodePiCommand, type PiCommand, writeParts } from './pi-input.js';
import path from 'node:path';
import { attachmentSummary, isTerminalSessionEvent, type CtxStatusResult, type SessionSummary, type SlashCommandInfo, type WorkspaceRecord } from '@pi-go/protocol';
import {
  compactMessagePayload,
  compactToolArgValue,
  compactToolResultValue,
  ReadOnlySessionIndexer,
  SessionConflictError,
  SessionNotFoundError,
  SessionReadError
} from './jsonl-indexer.js';
import { jsonlLines, liveEventSplitter, parseEntry, PiEventTooLargeError } from './jsonl-lines.js';
import {
  buildCtxStatusResult,
  isMagicContextInstalled,
  MAGIC_CONTEXT_COMMANDS,
  readMagicContextFromDb
} from './magic-context.js';
import { EventRingBuffer, type BufferedSessionEvent, type ReplayResult } from './ring-buffer.js';

export type SessionEventListener = (sessionId: string, buffered: BufferedSessionEvent) => void;
export type ExtensionUiDialogKind = 'select' | 'confirm' | 'input' | 'editor';
export interface ExtensionUiDialogRequest {
  sessionId: string;
  requestId: string;
  kind: ExtensionUiDialogKind;
  payload: Record<string, unknown>;
}

const DIALOG_UI_METHODS = new Set<string>(['select', 'confirm', 'input', 'editor']);
const DISPLAY_UI_METHODS = new Set<string>(['setStatus', 'setWidget', 'setTitle']);
const PIPE_DRAIN_MS = 500;
const DEFAULT_WORKER_IDLE_MS = 30 * 60_000;
// Only these calls should finish while Pi is idle. A prompt can still be
// inside an extension, even if get_state reports no active model or queue.
const CONTROL_RPCS = new Set([
  'get_state', 'get_fork_messages', 'set_model', 'set_thinking_level', 'set_session_name'
]);
const SESSION_WRITES = new Set(['prompt', 'compact', 'fork', 'set_model', 'set_thinking_level', 'set_session_name']);
const IDLE_CONFIRMATIONS = 3;

function reportsIdle(reply: Record<string, unknown>): boolean {
  const state = reply.data as Record<string, unknown> | undefined;
  return reply.success === true && reply.command === 'get_state' &&
    state?.isStreaming === false && state.isCompacting === false && state.pendingMessageCount === 0;
}

export class SessionFileChangedError extends Error {
  constructor() {
    super('SESSION_FILE_CHANGED: 会话文件缺失、损坏或已被替换，已暂停写入。请还原原文件后重试');
  }
}

function hasSessionFile(
  worker: Pick<WorkerEntry, 'sessionId' | 'sessionFile' | 'sessionFileSize' | 'unmaterializedFork'>,
  allowNewFork = false, expectedParent?: string
): boolean {
  const mayCreate = allowNewFork && worker.unmaterializedFork === true;
  if (!worker.sessionFile) return mayCreate;
  try {
    const stat = fs.lstatSync(worker.sessionFile, { throwIfNoEntry: false });
    if (!stat) return mayCreate;
    if (!stat.isFile() || stat.size < worker.sessionFileSize) return false;
    // A readable path alone is insufficient after external truncation or
    // replacement. Only inspect this session's header, never the full library.
    const [first] = jsonlLines(worker.sessionFile, 0, 256 * 1024, { blockSize: 8192 });
    const header = first && parseEntry(first.line);
    return header?.type === 'session' && header.id === worker.sessionId && !header.isSubagent &&
      (!expectedParent || (typeof header.parentSession === 'string' && !path.relative(expectedParent, header.parentSession)));
  } catch {
    return false;
  }
}

function canResumeSession(worker: WorkerEntry, reply: Record<string, unknown>): boolean {
  const state = reply.data as { sessionId?: unknown; sessionFile?: unknown } | undefined;
  if (state?.sessionId && state.sessionId !== worker.sessionId) return false;
  if (state?.sessionFile && (typeof state.sessionFile !== 'string' || path.relative(worker.sessionFile, state.sessionFile))) {
    return false;
  }
  return hasSessionFile(worker);
}

function assertWritable(worker: WorkerEntry): void {
  if (!hasSessionFile(worker, true)) throw new SessionFileChangedError();
}

function recordSessionSize(worker: WorkerEntry): void {
  if (!worker.sessionFile) return;
  try {
    const current = fs.lstatSync(worker.sessionFile);
    if (current.isFile()) {
      worker.sessionFileSize = Math.max(worker.sessionFileSize, current.size);
      worker.unmaterializedFork = false;
    }
  } catch {
    // A fork may not have been persisted yet. Keep the last known size.
  }
}

interface PendingUiEntry {
  kind: ExtensionUiDialogKind;
  payload: Record<string, unknown>;
  createdAt: number;
  timeoutTimer?: ReturnType<typeof setTimeout>;
}

interface PendingRpc {
  control?: boolean;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
}

function canSend(proc: ChildProcessWithoutNullStreams | null): proc is ChildProcessWithoutNullStreams {
  return !!proc && proc.exitCode === null && proc.signalCode === null && !proc.killed;
}

interface WorkerEntry {
  sessionId: string;
  streamId: string;
  cwd: string;
  sessionFile: string;
  sessionFileSize: number;
  hasResponded: boolean;
  completedRuns: number;
  awaitingAgentStart?: boolean;
  reloadPending?: boolean;
  expectsSettlement: boolean;
  parentSessionFile?: string;
  unmaterializedFork?: boolean;
  title?: string;
  explicitTitle?: boolean;
  createdAt: string;
  proc: ChildProcessWithoutNullStreams | null;
  watchdog?: ReturnType<typeof setTimeout>;
  healthProbe?: { id: string; idle: boolean };
  idleProbeId?: string;
  idleConfirmations: number;
  writing?: Promise<void>;
  compacting?: boolean;
  forking?: boolean;
  lastProgressAt?: number;
  mockMode: boolean;
  terminated: boolean;
  running: boolean;
  ring: EventRingBuffer;
  splitter: ReturnType<typeof liveEventSplitter>;
  lastActiveAt: number;
  lastMagicStatusLine?: string;
  lastCtxStatusNotify?: { text: string; level?: 'info' | 'warning' | 'error'; receivedAt: number };
  pendingRpc: Map<string, PendingRpc>;
  pendingUiRequests: Map<string, PendingUiEntry>;
  rpcSeq: number;
}

export interface ActiveWorkerInfo {
  sessionId: string;
  streamId: string;
  cwd: string;
  sessionFile: string;
  title?: string;
  createdAt: string;
  running: boolean;
  lastActiveAt: number;
}

export class SessionPool {
  private readonly workers = new Map<string, WorkerEntry>();
  private readonly switchingWorktrees = new Set<string>();
  // A graceful stop releases pool capacity immediately. File mutation must
  // still wait for every previous process using that session to exit.
  private readonly exiting = new Map<string, Set<Promise<void>>>();
  private readonly awaitingFileStop = new Set<string>();
  private readonly sessionMaxSeq = new Map<string, number>();
  private readonly poolBootId = randomBytes(4).toString('hex');
  private streamSeq = 0;
  private readonly commandCache = new Map<string, SlashCommandInfo[]>();
  private readonly maxWorkers: number;
  private readonly workerIdleMs: number;
  private idleSweep?: ReturnType<typeof setInterval>;
  private readonly rpcIdleMs: number;
  private readonly probeMs: number;
  private readonly piCommand: string;
  private readonly resolvePiCommand?: () => string | null;
  private readonly indexer: ReadOnlySessionIndexer;
  private readonly onEvent: SessionEventListener;
  private readonly onPendingRpcChange?: () => void;
  private readonly onUiRequest?: (req: ExtensionUiDialogRequest) => void;
  private readonly onUiRequestResolved?: (info: { sessionId: string; requestId: string }) => void;
  private readonly forceMock: boolean;
  private readonly agentDir: string;
  private readonly getPiSpawnArgs?: (cwd: string, restoresTools: boolean) => string[];
  private readonly getShutdownSignal?: () => AbortSignal;

  constructor(opts: {
    maxWorkers?: number;
    workerIdleMs?: number;
    rpcIdleMs?: number;
    probeMs?: number;
    piCommand?: string;
    resolvePiCommand?: () => string | null;
    agentDir?: string;
    getPiSpawnArgs?: (cwd: string, restoresTools: boolean) => string[];
    getShutdownSignal?: () => AbortSignal;
    indexer: ReadOnlySessionIndexer;
    onEvent: SessionEventListener;
    onPendingRpcChange?: () => void;
    onUiRequest?: (req: ExtensionUiDialogRequest) => void;
    onUiRequestResolved?: (info: { sessionId: string; requestId: string }) => void;
    forceMock?: boolean;
  }) {
    this.maxWorkers = opts.maxWorkers ?? 4;
    const idle = opts.workerIdleMs ?? Number(process.env.PI_GO_WORKER_IDLE_MS?.trim() || DEFAULT_WORKER_IDLE_MS);
    this.workerIdleMs = Number.isSafeInteger(idle) && idle >= 0 ? idle : DEFAULT_WORKER_IDLE_MS;
    this.rpcIdleMs = opts.rpcIdleMs ?? 20_000;
    this.probeMs = opts.probeMs ?? 5_000;
    this.piCommand = opts.piCommand ?? 'pi';
    this.resolvePiCommand = opts.resolvePiCommand;
    this.agentDir = piAgentDir(opts.agentDir);
    this.getPiSpawnArgs = opts.getPiSpawnArgs;
    this.getShutdownSignal = opts.getShutdownSignal;
    this.indexer = opts.indexer;
    this.onEvent = opts.onEvent;
    this.onPendingRpcChange = opts.onPendingRpcChange;
    this.onUiRequest = opts.onUiRequest;
    this.onUiRequestResolved = opts.onUiRequestResolved;
    this.forceMock = opts.forceMock ?? process.env.PIGO_MOCK_PI === '1';
  }

  private nextStreamId(): string {
    this.streamSeq += 1;
    return `w-${this.poolBootId}-${this.streamSeq}`;
  }

  private getSessionSeqFloor(sessionId: string): number {
    return this.sessionMaxSeq.get(sessionId) ?? 0;
  }

  private recordSessionSeq(sessionId: string, seq: number): void {
    if (seq <= 0) return;
    const prev = this.sessionMaxSeq.get(sessionId) ?? 0;
    if (seq > prev) {
      if (!this.sessionMaxSeq.has(sessionId) && this.sessionMaxSeq.size >= 4096) {
        const oldest = this.sessionMaxSeq.keys().next().value;
        if (oldest) this.sessionMaxSeq.delete(oldest);
      }
      this.sessionMaxSeq.set(sessionId, seq);
    }
  }

  getRunningSessionIds(): Set<string> {
    const out = new Set<string>();
    for (const [id, w] of this.workers) {
      if (w.running) out.add(id);
    }
    return out;
  }

  hasWorker(sessionId: string): boolean {
    return this.workers.has(sessionId);
  }

  getActiveWorkerInfo(sessionId: string): ActiveWorkerInfo | null {
    const w = this.workers.get(sessionId);
    if (!w || w.terminated) return null;
    if (!w.mockMode && !canSend(w.proc)) {
      return null;
    }
    return {
      sessionId: w.sessionId,
      streamId: w.streamId,
      cwd: w.cwd,
      sessionFile: w.sessionFile,
      title: w.title,
      createdAt: w.createdAt,
      running: w.running,
      lastActiveAt: w.lastActiveAt
    };
  }

  setWorkerTitle(sessionId: string, title: string): void {
    const w = this.workers.get(sessionId);
    if (w && title.trim()) {
      this.indexer.noteSessionWrite(w.sessionFile);
      recordSessionSize(w);
      w.title = title.trim();
      w.explicitTitle = true;
      w.lastActiveAt = Date.now();
    }
  }

  listPendingUiRequests(sessionId?: string): ExtensionUiDialogRequest[] {
    const items: Array<ExtensionUiDialogRequest & { createdAt: number }> = [];
    for (const w of this.workers.values()) {
      if (w.terminated) continue;
      if (!w.mockMode && !canSend(w.proc)) continue;
      if (sessionId && w.sessionId !== sessionId) continue;
      for (const [requestId, entry] of w.pendingUiRequests.entries()) {
        items.push({
          sessionId: w.sessionId,
          requestId,
          kind: entry.kind,
          payload: entry.payload,
          createdAt: entry.createdAt
        });
      }
    }
    items.sort((a, b) => a.createdAt - b.createdAt);
    return items.map(({ sessionId: sid, requestId, kind, payload }) => ({
      sessionId: sid,
      requestId,
      kind,
      payload
    }));
  }

  listLiveWorkerSessions(workspaces: WorkspaceRecord[]): SessionSummary[] {
    const out: SessionSummary[] = [];
    const findWorkspace = workspaceLookup(workspaces);
    for (const w of this.workers.values()) {
      if (w.terminated) continue;
      if (!w.mockMode && !canSend(w.proc)) continue;
      const ws = findWorkspace(w.cwd);
      out.push({
        id: w.sessionId,
        workspaceId: ws?.id ?? 'unassigned',
        workspacePath: w.cwd || ws?.path || '',
        title: w.title || '未命名对话',
        updatedAt: new Date(w.lastActiveAt).toISOString(),
        messageCount: 0,
        running: w.running,
        preview: '',
        sizeBytes: 0
      });
    }
    return out;
  }

  async withWorktreeChange<T>(root: string, action: () => Promise<T>): Promise<T> {
    const realRoot = fs.realpathSync.native(root);
    for (const other of this.switchingWorktrees) {
      if (containsPath(realRoot, other) || containsPath(other, realRoot)) {
        throw new Error('WORKSPACE_BUSY: 此仓库正在切换分支');
      }
    }
    for (const worker of this.workers.values()) {
      if (this.isWorkerBusy(worker) && containsPath(realRoot, workerPath(worker.cwd))) {
        throw new Error('WORKSPACE_BUSY: 此仓库有正在运行的会话，请等待结束后再切换分支');
      }
    }
    this.switchingWorktrees.add(realRoot);
    try {
      return await action();
    } finally {
      this.switchingWorktrees.delete(realRoot);
    }
  }

  private requireStableWorktree(cwd: string): void {
    if (!this.switchingWorktrees.size) return;
    const target = workerPath(cwd);
    for (const root of this.switchingWorktrees) {
      if (containsPath(root, target)) throw new Error('WORKSPACE_BUSY: 正在切换分支，请稍后重试');
    }
  }

  get busyWorkerCount(): number {
    let count = this.awaitingFileStop.size + this.switchingWorktrees.size;
    for (const worker of this.workers.values()) {
      if (this.isWorkerBusy(worker)) count++;
    }
    return count;
  }

  get activeWorkerCount(): number {
    return this.workers.size;
  }

  // File checks belong at update boundaries, not in per-token telemetry.
  restartBlocker(): string | undefined {
    for (const worker of this.workers.values()) {
      if (!this.isIdle(worker)) return '正在处理会话';
      if (!hasSessionFile(worker)) {
        return worker.unmaterializedFork ? '有分支尚未保存，请先发送消息或删除空分支'
          : '会话文件无法恢复，请检查并还原原文件';
      }
    }
    return undefined;
  }

  // Pi changes sessions inside the same process. Hold that process across
  // both replies and the disk lookup, even if a settings refresh intervenes.
  async forkSession(sessionId: string, cwd: string, entryId: string) {
    const worker = this.ensureWorker(sessionId, cwd, { write: true });
    if (!this.isIdle(worker)) throw new Error('SESSION_BUSY: 请等待当前会话完成后再分叉');
    const current = () => this.workers.get(sessionId) === worker && !!this.getActiveWorkerInfo(sessionId);
    const invalid = () => new Error('FORK_UNCONFIRMED: 无法确认新分支，已保留原会话，请刷新会话列表');
    worker.forking = true;
    try {
      const reply = await this.sendRpc(sessionId, cwd, { type: 'fork', entryId }) as
        { text?: string; cancelled?: boolean } | undefined;
      const text = typeof reply?.text === 'string' ? reply.text : undefined;
      if (reply?.cancelled === true) return { cancelled: true as const, sessionId, text };
      // Never let get_state spawn a replacement pointing at the old file.
      if (!current()) throw invalid();
      const state = await this.sendRpc(sessionId, cwd, { type: 'get_state' }) as
        { sessionId?: string; sessionFile?: string } | undefined;
      const id = state?.sessionId;
      const file = state?.sessionFile;
      // The worker was started with an explicit --session-dir. A first-turn
      // fork has a destination there but Pi may not have flushed its header.
      if (typeof id !== 'string' || !id.trim() || id !== id.trim() || /[\\/:\0]/.test(id) || id === sessionId ||
          typeof file !== 'string' || !path.isAbsolute(file) || !file.endsWith('.jsonl') ||
          path.relative(path.dirname(worker.sessionFile), path.dirname(file)) || !path.relative(worker.sessionFile, file)) {
        throw invalid();
      }
      const title = text?.trim() ? `${attachmentSummary(text.trim()).slice(0, 40)} (分支)` : '分叉对话';
      return await this.indexer.withSessionLookup(id, () => {
        const existing = this.indexer.findSessionFile(id);
        const target = { sessionId: id, sessionFile: file, sessionFileSize: 0, unmaterializedFork: !existing };
        if (!current() || (existing && path.relative(existing, file)) ||
            !hasSessionFile(target, true, worker.sessionFile) ||
            !this.rebindWorkerSession(sessionId, id, file, { title })) throw invalid();
        return { cancelled: false as const, sessionId: id, sessionFile: file, text };
      }, this.getShutdownSignal?.());
    } catch (error) {
      // A lost reply does not imply the fork failed. Never replay it or let
      // the next prompt for the original ID reach a possibly switched Pi.
      if (this.workers.get(sessionId) === worker) {
        this.failAndRemoveWorker(worker, invalid().message, { emitError: false });
      }
      throw error;
    } finally {
      worker.forking = false;
      this.onPendingRpcChange?.();
    }
  }

  rebindWorkerSession(
    oldSessionId: string,
    newSessionId: string,
    newSessionFile?: string,
    opts?: { title?: string }
  ): boolean {
    const worker = this.workers.get(oldSessionId);
    if (!worker || !newSessionId || this.workers.has(newSessionId) ||
        this.exiting.has(newSessionId) || this.isStoppingForFileChange(newSessionId)) return false;
    this.recordSessionSeq(oldSessionId, worker.ring.maxSeq);
    const oldSessionFile = worker.sessionFile;
    this.workers.delete(oldSessionId);
    worker.idleProbeId = undefined;
    worker.lastCtxStatusNotify = undefined;
    worker.lastMagicStatusLine = undefined;
    worker.sessionId = newSessionId;
    worker.sessionFileSize = 0;
    worker.parentSessionFile = oldSessionFile;
    if (newSessionFile && newSessionFile.trim()) {
      worker.sessionFile = path.resolve(newSessionFile);
    } else {
      worker.sessionFile = '';
    }
    worker.unmaterializedFork = true;
    recordSessionSize(worker);
    if (opts?.title?.trim()) {
      worker.title = opts.title.trim();
      worker.explicitTitle = false;
    }
    worker.createdAt = new Date().toISOString();
    worker.streamId = this.nextStreamId();
    worker.ring = new EventRingBuffer(2000, this.getSessionSeqFloor(newSessionId), worker.streamId);
    worker.lastActiveAt = Date.now();
    this.workers.set(newSessionId, worker);
    return true;
  }

  replay(sessionId: string, lastSeq: number, expectedStreamId?: string): ReplayResult {
    const w = this.workers.get(sessionId);
    if (!w) {
      const floor = this.getSessionSeqFloor(sessionId);
      return { mode: 'snapshot', minSeq: floor + 1, maxSeq: floor };
    }
    if (expectedStreamId && w.streamId !== expectedStreamId) {
      return { mode: 'snapshot', minSeq: w.ring.minSeq, maxSeq: w.ring.maxSeq, streamId: w.streamId };
    }
    return w.ring.replaySince(lastSeq);
  }

  /**
   * Cold-start zero-process command discovery: returns cached workspace get_commands
   * merged with static scan of .pi/prompts and .pi/skills without spawning Pi.
   */
  getCachedCommands(workspacePath?: string): SlashCommandInfo[] {
    const key = workspacePath ? path.resolve(workspacePath) : '__global__';
    const cached = this.commandCache.get(key) ?? [];
    const staticCmds = this.scanStaticCommands(workspacePath);
    const seen = new Set<string>();
    const merged: SlashCommandInfo[] = [];
    for (const item of [...cached, ...staticCmds]) {
      if (!seen.has(item.name)) {
        seen.add(item.name);
        merged.push(item);
      }
    }
    return merged;
  }

  private scanStaticCommands(workspacePath?: string): SlashCommandInfo[] {
    const out: SlashCommandInfo[] = [];
    const promptDirs = [path.join(this.agentDir, 'prompts')];
    const skillDirs = [path.join(this.agentDir, 'skills')];
    if (workspacePath) {
      promptDirs.push(path.join(workspacePath, '.pi', 'prompts'));
      skillDirs.push(path.join(workspacePath, '.pi', 'skills'));
    }

    if (isMagicContextInstalled(this.agentDir)) {
      out.push(...MAGIC_CONTEXT_COMMANDS);
    }

    for (const dir of promptDirs) {
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith('.md')) {
          out.push({
            name: `/${path.basename(f, '.md')}`,
            description: '工作区 / 全局 Prompt 模板',
            source: 'prompt'
          });
        }
      }
    }

    for (const dir of skillDirs) {
      if (!fs.existsSync(dir)) continue;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isDirectory() && fs.existsSync(path.join(dir, ent.name, 'SKILL.md'))) {
          out.push({
            name: `/skill:${ent.name}`,
            description: `Pi Skill · ${ent.name}`,
            source: 'skill'
          });
        }
      }
    }
    return out;
  }

  private hasPiWork(w: WorkerEntry): boolean {
    return w.running || w.pendingRpc.size > 0 || w.pendingUiRequests.size > 0;
  }

  private isWorkerBusy(w: WorkerEntry): boolean {
    return !!w.forking || this.hasPiWork(w);
  }

  private idleExceptControls(worker: WorkerEntry): boolean {
    if ((worker.running && !worker.awaitingAgentStart) || worker.compacting || worker.writing || worker.pendingUiRequests.size) return false;
    for (const rpc of worker.pendingRpc.values()) if (!rpc.control) return false;
    return true;
  }

  private isIdle(worker: WorkerEntry): boolean {
    return !worker.terminated && !this.isWorkerBusy(worker) && !worker.compacting && !worker.writing;
  }

  private canRetireIdle(worker: WorkerEntry): boolean {
    return this.isIdle(worker) &&
      !worker.unmaterializedFork && Date.now() - Math.max(worker.lastActiveAt, worker.lastProgressAt ?? 0) >= this.workerIdleMs;
  }

  // A settings change or a new session must not discard the only surviving
  // copy of a conversation. A first-turn fork may still need its header.
  private prepareForRelease(worker: WorkerEntry): boolean {
    this.materializeUnmaterializedForkIfNeeded(worker);
    if (!hasSessionFile(worker)) return false;
    worker.unmaterializedFork = false;
    return true;
  }

  // A quiet pipe alone is not enough. Ask Pi whether it still has queued
  // messages or background work. Never stack probes when it doesn't answer.
  private watchIdleWorkers(): void {
    if (!this.workerIdleMs || this.idleSweep) return;
    this.idleSweep = setInterval(() => {
      for (const worker of this.workers.values()) {
        if (worker.idleProbeId || !canSend(worker.proc) || !this.canRetireIdle(worker)) continue;
        worker.idleProbeId = 'idle-' + worker.rpcSeq++;
        this.writeToWorker(worker, worker.proc, JSON.stringify({ type: 'get_state', id: worker.idleProbeId }));
      }
    }, Math.min(this.workerIdleMs, 60_000));
    this.idleSweep.unref();
  }

  private ensureCapacityOrThrow(): void {
    // Allow a replacement to start during graceful shutdown. Bound the
    // overlap to one extra generation, including multiple stops for one ID.
    // Check before evicting another worker or touching the new session file.
    let processes = this.workers.size;
    for (const group of this.exiting.values()) processes += group.size;
    if (processes >= 2 * this.maxWorkers) {
      throw new Error('WORKER_POOL_BUSY: 正在等待之前的 Pi 进程退出，请稍后重试');
    }
    while (this.workers.size >= this.maxWorkers) {
      const candidates = [...this.workers.values()].filter(w => this.isIdle(w));
      const oldestIdle = candidates.sort((a, b) => a.lastActiveAt - b.lastActiveAt)
        .find(w => this.prepareForRelease(w));
      if (!oldestIdle) {
        if (candidates.length) {
          throw new Error('WORKER_POOL_BUSY: 会话文件异常，暂时无法释放名额。请还原文件或等待其他会话空闲后重试');
        }
        throw new Error(
          `WORKER_POOL_BUSY: 当前并发会话已达上限 (${this.maxWorkers}) 且均处于忙碌或等待扩展确认状态，请等待已有任务或扩展弹窗完成后再试`
        );
      }
      this.stopWorkerGracefully(oldestIdle.sessionId);
    }
  }

  private materializeUnmaterializedForkIfNeeded(worker: WorkerEntry): void {
    if (!worker.unmaterializedFork) return;
    try {
      const rootResolved = path.resolve(this.indexer.sessionsRoot);
      const headerObj: Record<string, unknown> = {
        type: 'session',
        version: 3,
        id: worker.sessionId,
        timestamp: worker.createdAt || new Date().toISOString(),
        cwd: path.resolve(worker.cwd),
        ...(worker.parentSessionFile ? { parentSession: worker.parentSessionFile } : {})
      };
      const lines = [JSON.stringify(headerObj)];
      if (worker.explicitTitle && worker.title?.trim()) {
        lines.push(
          JSON.stringify({
            type: 'session_info',
            timestamp: new Date().toISOString(),
            name: worker.title.trim()
          })
        );
      }

      const candidate = worker.sessionFile ? path.resolve(worker.sessionFile) : '';
      if (candidate && containsPath(rootResolved, candidate)) {
        if (fs.existsSync(candidate)) return;
        fs.mkdirSync(path.dirname(candidate), { recursive: true });
        fs.writeFileSync(candidate, lines.join('\n') + '\n', { flag: 'wx', mode: 0o600 });
        return;
      }

      // Fallback when Pi did not provide a sessionFile path inside sessionsRoot
      const existing = this.indexer.resolveSessionFile(worker.sessionId);
      if (existing.status === 'not_found') {
        const created = this.indexer.createSessionFile(worker.sessionId, worker.cwd);
        if (worker.explicitTitle && worker.title?.trim()) {
          this.indexer.appendSessionName(worker.sessionId, worker.title.trim(), worker.cwd);
        }
        worker.sessionFile = created;
      }
    } catch {
      // Release checks the file before stopping. Exit is best-effort.
    }
  }

  private failAndRemoveWorker(
    worker: WorkerEntry,
    errDetail: string,
    opts?: { emitError?: boolean; discardUnmaterialized?: boolean; requestedStop?: boolean }
  ): void {
    if (worker.terminated) return;
    worker.terminated = true;
    clearTimeout(worker.watchdog);
    const proc = worker.proc;
    worker.proc = null;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      this.retireProcess(worker.sessionId, proc, !opts?.requestedStop);
    }
    const wasRunning = worker.running;
    worker.running = false;
    this.recordSessionSeq(worker.sessionId, worker.ring.maxSeq);
    // Pipe listeners can outlive this worker if an extension delays exit.
    // Only the sequence floor is needed when a replacement starts.
    worker.ring.clear();
    worker.splitter = liveEventSplitter();
    if (this.workers.get(worker.sessionId) === worker) {
      this.workers.delete(worker.sessionId);
      if (!this.workers.size) {
        clearInterval(this.idleSweep);
        this.idleSweep = undefined;
      }
    }
    if (!opts?.discardUnmaterialized) {
      this.materializeUnmaterializedForkIfNeeded(worker);
    } else {
      worker.unmaterializedFork = false;
    }
    const err = new Error(errDetail);
    const pending = [...worker.pendingRpc.values()];
    worker.pendingRpc.clear();
    if (pending.length > 0 || wasRunning) this.onPendingRpcChange?.();
    for (const p of pending) {
      p.reject(err);
    }
    if (worker.pendingUiRequests.size > 0) {
      const uiEntries = [...worker.pendingUiRequests.entries()];
      worker.pendingUiRequests.clear();
      for (const [requestId, entry] of uiEntries) {
        if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
        this.onUiRequestResolved?.({ sessionId: worker.sessionId, requestId });
      }
    }
    if (opts?.emitError || (opts?.emitError === undefined && wasRunning)) {
      this.emitEvent(worker, { type: 'agent_error', error: errDetail }, { allowTerminated: true });
    }
  }

  ensureWorker(sessionId: string, cwd: string, opts?: { create?: boolean; write?: boolean }): WorkerEntry {
    if (this.getShutdownSignal?.().aborted) throw new Error('HOST_STOPPING: Host 正在停止，无法启动 Pi');
    if (this.isStoppingForFileChange(sessionId)) throw new Error('SESSION_BUSY: 正在等待 Pi 会话进程退出');
    const create = Boolean(opts?.create);
    const existing = this.workers.get(sessionId);
    this.requireStableWorktree(existing?.cwd ?? cwd);
    if (existing) {
      const deadReal = !existing.mockMode && (existing.terminated || !canSend(existing.proc));
      if (deadReal) {
        this.failAndRemoveWorker(existing, 'PI_PROCESS_EXITED: Pi 进程已退出', { emitError: false });
        if (this.isStoppingForFileChange(sessionId)) throw new Error('SESSION_BUSY: 正在等待 Pi 会话进程退出');
      } else {
        if (create) {
          throw new Error(`会话已存在（${sessionId}）`);
        }
        if (opts?.write) assertWritable(existing);
        existing.idleProbeId = undefined;
        existing.lastActiveAt = Date.now();
        return existing;
      }
    }

    let command: ReturnType<typeof cliCommand> | undefined;
    if (!this.forceMock) {
      const binary = this.resolvePiCommand?.() ?? findExecutable(this.piCommand);
      if (!binary) {
        throw new Error(`PI_UNAVAILABLE: 未找到 Pi 可执行文件 "${this.piCommand}"，请先安装或检查 PATH 配置`);
      }
      // Resolve shims before allocating a session file or evicting an idle worker.
      try {
        command = cliCommand(binary, []);
      } catch (err) {
        throw new Error(`PI_SPAWN_FAILED: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Check capacity BEFORE creating any session file or spawning a new Pi process
    this.ensureCapacityOrThrow();

    let sessionFile: string;
    let effectiveCwd = path.resolve(cwd);
    if (create) {
      sessionFile = this.indexer.createSessionFile(sessionId, effectiveCwd);
    } else {
      const lookup = this.indexer.resolveSessionFile(sessionId);
      if (lookup.status === 'conflict') {
        throw new SessionConflictError(
          sessionId,
          lookup.matches.map((m) => m.filePath)
        );
      }
      if (lookup.status === 'unreadable') {
        throw new SessionReadError(sessionId, lookup.unreadablePaths, lookup.error);
      }
      if (lookup.status === 'not_found') {
        throw new SessionNotFoundError(sessionId);
      }
      sessionFile = lookup.match.filePath;
      if (lookup.match.cwd && fs.existsSync(lookup.match.cwd)) {
        effectiveCwd = path.resolve(lookup.match.cwd);
        this.requireStableWorktree(effectiveCwd);
      }
    }

    let sessionFileSize = 0;
    try {
      sessionFileSize = fs.statSync(sessionFile).size;
    } catch {
      sessionFileSize = 0;
    }

    const streamId = this.nextStreamId();
    const capabilities = command && piCommandCapabilities(command);
    const worker: WorkerEntry = {
      sessionId,
      streamId,
      cwd: effectiveCwd,
      sessionFile,
      sessionFileSize,
      hasResponded: false,
      completedRuns: 0,
      idleConfirmations: 0,
      expectsSettlement: capabilities?.agentSettled ?? false,
      createdAt: new Date().toISOString(),
      proc: null,
      mockMode: this.forceMock,
      terminated: false,
      running: false,
      ring: new EventRingBuffer(2000, this.getSessionSeqFloor(sessionId), streamId),
      splitter: liveEventSplitter(),
      lastActiveAt: Date.now(),
      pendingRpc: new Map(),
      pendingUiRequests: new Map(),
      rpcSeq: 1
    };

    if (!create && opts?.write) assertWritable(worker);
    if (command) {
      let proc: ChildProcessWithoutNullStreams;
      try {
        // Magic Context guardrail §4.4: inherit MAGIC_CONTEXT_STORAGE_DIR and do NOT force auto_compaction
        const extraArgs = this.getPiSpawnArgs?.(effectiveCwd, capabilities?.restoresTools ?? false) ?? [];
        // --session opens this file but Pi resolves the destination of /fork
        // independently. Keep branches beside their parent in the same index.
        const args = [
          ...command.args, '--mode', 'rpc', '--session', sessionFile,
          '--session-dir', path.dirname(sessionFile), ...extraArgs
        ];
        proc = spawn(command.file, args, {
          windowsHide: true,
          cwd: effectiveCwd,
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: this.agentDir,
            PI_GO_SESSION_ROOT: this.indexer.sessionsRoot
          },
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`PI_SPAWN_FAILED: 启动 Pi 进程失败 (${msg})`);
      }

      worker.proc = proc;

      let stderrBuf = '';
      proc.stderr.on('data', (chunk: Buffer) => {
        stderrBuf = `${stderrBuf}${chunk.toString('utf8')}`.slice(-2000);
      });
      proc.stderr.on('error', err => { stderrBuf = err.message; });
      proc.stdout.on('error', err => {
        this.failAndRemoveWorker(worker, `PI_PIPE_ERROR: Pi 标准输出管道断开 (${err.message})`, { emitError: true });
      });
      proc.stdin.on('error', (err) => {
        this.failAndRemoveWorker(worker, `PI_PIPE_ERROR: Pi 标准输入管道断开 (${err.message})`, { emitError: true });
      });
      const consume = (chunk?: Buffer) => {
        if (worker.terminated) return;
        try {
          const frames = chunk ? worker.splitter.push(chunk) : worker.splitter.flush();
          for (const line of frames) this.handleWorkerLine(worker, line);
        } catch (error) {
          const detail = error instanceof PiEventTooLargeError ? error.message : 'PI_PIPE_ERROR: 无法处理 Pi 输出，已停止该会话进程';
          this.failAndRemoveWorker(worker, detail, { emitError: true });
        }
      };
      proc.stdout.on('data', consume);
      // Either the process or its output pipe can close first. Give the
      // other side a chance to finish, including any final stderr message.
      let drain: NodeJS.Timeout | undefined;
      const outputEnded = () => {
        if (worker.terminated) return;
        consume();
        if (worker.terminated || drain || !canSend(proc)) return;
        // A pending extension dialog suppresses normal health checks, but
        // even a running process cannot answer after stdout reaches EOF.
        drain = setTimeout(() => {
          if (canSend(proc)) {
            this.failAndRemoveWorker(worker, 'PI_PIPE_ERROR: Pi 标准输出管道已关闭', {
              emitError: this.isWorkerBusy(worker)
            });
          }
        }, PIPE_DRAIN_MS).unref();
      };
      proc.stdout.once('end', outputEnded);
      proc.stdout.once('close', outputEnded);
      proc.on('error', (err) => {
        this.failAndRemoveWorker(worker, `PI_SPAWN_FAILED: Pi 进程启动或运行出错 (${err.message})`, {
          emitError: true
        });
      });
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        clearTimeout(drain);
        if (worker.terminated) return;
        const wasRunning = worker.running;
        const errDetail =
          stderrBuf.trim() || `PI_PROCESS_EXITED: Pi RPC 进程已退出 (code=${code ?? 'unknown'}, signal=${signal ?? 'none'})`;
        this.failAndRemoveWorker(worker, errDetail, {
          emitError: wasRunning || Boolean(code && code !== 0)
        });
      };
      proc.once('close', finish);
      proc.once('exit', (code, signal) => {
        clearTimeout(drain);
        if (proc.stdout.readableEnded && proc.stderr.readableEnded) return finish(code, signal);
        const release = () => {
          proc.stdout.destroy();
          proc.stderr.destroy();
          finish(code, signal);
        };
        if (worker.terminated) return release();
        drain = setTimeout(release, PIPE_DRAIN_MS).unref();
      });
    }

    this.workers.set(sessionId, worker);
    this.watchIdleWorkers();
    return worker;
  }

  private emitEvent(
    worker: WorkerEntry,
    event: Record<string, unknown>,
    opts?: { allowTerminated?: boolean; bytes?: number; background?: boolean }
  ): void {
    if (!opts?.allowTerminated && (worker.terminated || this.workers.get(worker.sessionId) !== worker)) {
      return;
    }
    if (!opts?.background && event.type !== 'message_update') this.indexer.noteSessionWrite(worker.sessionFile);
    const buffered = worker.ring.push(event, opts?.bytes);
    this.recordSessionSeq(worker.sessionId, buffered.seq);
    if (!opts?.background) worker.lastActiveAt = Date.now();
    this.onEvent(worker.sessionId, buffered);
  }

  private compactLiveEvent(parsed: Record<string, unknown>): boolean {
    const type = parsed.type;
    let compacted = false;

    if (type === 'message_update') {
      const update = parsed.assistantMessageEvent as Record<string, unknown> | undefined;
      if (update && typeof update === 'object') {
        if ('message' in parsed) {
          delete parsed.message;
          compacted = true;
        }
        if ('partial' in update) {
          delete update.partial;
          compacted = true;
        }
        if (update.toolCall && typeof update.toolCall === 'object') {
          const tc = update.toolCall as Record<string, unknown>;
          if (tc.arguments !== undefined) {
            const cArgs = compactToolArgValue(tc.arguments);
            if (cArgs !== tc.arguments) {
              tc.arguments = cArgs;
              compacted = true;
            }
          }
          if (tc.input !== undefined) {
            const cInput = compactToolArgValue(tc.input);
            if (cInput !== tc.input) {
              tc.input = cInput;
              compacted = true;
            }
          }
        }
      }
      return compacted;
    }

    // Pi can repeat both the command arguments and cumulative stdout on
    // every progress update. Cap them before either replay or broadcast.
    if (type === 'tool_execution_start' || type === 'tool_execution_update' || type === 'tool_execution_end') {
      for (const field of ['args', 'arguments', 'input', 'partialResult', 'result'] as const) {
        const value = parsed[field];
        if (value === undefined) continue;
        const next = field === 'partialResult' || field === 'result'
          ? compactToolResultValue(value) : compactToolArgValue(value);
        if (next !== value) {
          parsed[field] = next;
          compacted = true;
        }
      }
      return compacted;
    }

    if (type === 'message_start' || type === 'message_end') {
      if (parsed.message && typeof parsed.message === 'object') {
        const msg = parsed.message as Record<string, unknown>;
        const nextMsg = compactMessagePayload(msg, { compactAssistantText: false });
        if (nextMsg !== msg) {
          parsed.message = nextMsg;
          compacted = true;
        }
      }
      return compacted;
    }

    if (type === 'turn_end') {
      if (parsed.message && typeof parsed.message === 'object') {
        const msg = parsed.message as Record<string, unknown>;
        const nextMsg = compactMessagePayload(msg, { compactAssistantText: false });
        if (nextMsg !== msg) {
          parsed.message = nextMsg;
          compacted = true;
        }
      }
      if (Array.isArray(parsed.toolResults)) {
        let trChanged = false;
        const nextResults = parsed.toolResults.map((item) => {
          if (!item || typeof item !== 'object') return item;
          const obj = item as Record<string, unknown>;
          const nextItem =
            obj.role === 'toolResult'
              ? compactMessagePayload(obj, { compactAssistantText: false })
              : compactToolResultValue(obj);
          if (nextItem !== item) trChanged = true;
          return nextItem;
        });
        if (trChanged) {
          parsed.toolResults = nextResults;
          compacted = true;
        }
      }
      return compacted;
    }

    if ((type === 'agent_end' || type === 'agent_settled') && Array.isArray(parsed.messages)) {
      let msgsChanged = false;
      const nextMsgs = parsed.messages.map((item) => {
        if (!item || typeof item !== 'object') return item;
        const obj = item as Record<string, unknown>;
        const nextObj = compactMessagePayload(obj, { compactAssistantText: true });
        if (nextObj !== obj) msgsChanged = true;
        return nextObj;
      });
      if (msgsChanged) {
        parsed.messages = nextMsgs;
        compacted = true;
      }
      return compacted;
    }

    return false;
  }

  private handleWorkerLine(worker: WorkerEntry, line: string | Record<string, unknown>): void {
    if (worker.terminated || this.workers.get(worker.sessionId) !== worker) {
      return;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = typeof line === 'string' ? JSON.parse(line) as Record<string, unknown> : line;
    } catch {
      return;
    }
    // Some extensions write diagnostics to stdout. Valid JSON alone does
    // not indicate a Pi event or progress on an outstanding request.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        typeof parsed.type !== 'string' || !parsed.type.trim()) return;
    if (parsed.type === 'extension_ui_request' && typeof parsed.method === 'string' && DISPLAY_UI_METHODS.has(parsed.method)) {
      if (parsed.method === 'setStatus' && parsed.statusKey === 'magic-context' &&
          typeof parsed.statusText === 'string' && parsed.statusText.trim()) {
        worker.lastMagicStatusLine = parsed.statusText.trim();
      }
      // A clock or status widget can redraw forever. Keep delivering it,
      // but only treat it as progress during actual extension or agent work.
      if (this.idleExceptControls(worker)) {
        this.emitEvent(worker, parsed, { background: true, bytes: typeof line === 'string' ? Buffer.byteLength(line) : undefined });
        return;
      }
    }
    worker.hasResponded = true;
    const idleId = worker.idleProbeId;
    worker.idleProbeId = undefined;
    if (idleId && parsed.type === 'response' && parsed.id === idleId) {
      if (reportsIdle(parsed) && this.canRetireIdle(worker) && canResumeSession(worker, parsed)) {
        this.stopWorkerGracefully(worker.sessionId);
      } else {
        worker.lastProgressAt = Date.now();
      }
      return;
    }
    worker.lastProgressAt = Date.now();
    const probe = worker.healthProbe;
    if (probe && parsed.type === 'response' && parsed.id === probe.id) {
      probe.idle = reportsIdle(parsed);
      return;
    }
    // Any real progress invalidates the probe, even during its grace period.
    worker.healthProbe = undefined;
    worker.idleConfirmations = 0;
    if (parsed.type === 'response' && typeof parsed.id === 'string') {
      const pending = worker.pendingRpc.get(parsed.id);
      if (pending) {
        worker.pendingRpc.delete(parsed.id);
        if (parsed.success === false) {
          pending.reject(new Error(String(parsed.error || 'Pi RPC error')));
        } else {
          pending.resolve(parsed.data ?? parsed);
        }
        this.onPendingRpcChange?.();
      }
      return;
    }

    if (parsed.type === 'agent_settled') worker.expectsSettlement = true;
    if (worker.expectsSettlement && worker.running &&
        (parsed.type === 'agent_end' || parsed.type === 'auto_retry_end')) {
      parsed.awaitingSettlement = true;
    }
    if (parsed.type === 'agent_start' || parsed.type === 'auto_retry_start') {
      worker.awaitingAgentStart = false;
      worker.running = true;
      this.watchWorker(worker);
    }
    if (isTerminalSessionEvent(parsed)) {
      worker.completedRuns++;
      worker.awaitingAgentStart = false;
      worker.running = false;
      recordSessionSize(worker);
    }
    if (parsed.type === 'extension_ui_request') {
      const method = String(parsed.method || '');
      const requestId = typeof parsed.id === 'string' ? parsed.id : '';
      if (DIALOG_UI_METHODS.has(method) && requestId) {
        const kind = method as ExtensionUiDialogKind;
        const prev = worker.pendingUiRequests.get(requestId);
        if (prev?.timeoutTimer) clearTimeout(prev.timeoutTimer);
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        if (typeof parsed.timeout === 'number' && parsed.timeout > 0) {
          timeoutTimer = setTimeout(() => {
            if (worker.pendingUiRequests.delete(requestId)) {
              this.onUiRequestResolved?.({ sessionId: worker.sessionId, requestId });
            }
          }, parsed.timeout);
        }
        worker.pendingUiRequests.set(requestId, {
          kind,
          payload: parsed,
          createdAt: Date.now(),
          timeoutTimer
        });
        worker.lastActiveAt = Date.now();
        this.onUiRequest?.({
          sessionId: worker.sessionId,
          requestId,
          kind,
          payload: parsed
        });
        return;
      }

      if (method === 'notify' && typeof parsed.message === 'string') {
        const msgText = parsed.message;
        const notifyType =
          parsed.notifyType === 'warning' || parsed.notifyType === 'error' ? parsed.notifyType : 'info';
        if (msgText.includes('Magic Context Status') || msgText.includes('Context:')) {
          worker.lastCtxStatusNotify = {
            text: msgText,
            level: notifyType,
            receivedAt: Date.now()
          };
        }
      }
    }
    // Strip duplicate partial copies and compact oversized tool/binary payloads
    // before buffering and E2EE broadcasting, while keeping deltas, tool IDs,
    // final assistant messages, and usage metadata intact.
    const compacted = this.compactLiveEvent(parsed);
    this.emitEvent(worker, parsed, compacted || parsed.awaitingSettlement || typeof line !== 'string'
      ? undefined : { bytes: Buffer.byteLength(line) });
  }

  /**
   * One-shot extension UI dialog response: preserves original Pi requestId, formats fields by dialog kind
   * (confirmed / value / cancelled), never enters pendingRpc, and settles at most once across all clients.
   */
  respondExtensionUi(
    sessionId: string,
    requestId: string,
    response: { value?: unknown; confirmed?: boolean; cancelled?: boolean }
  ): { handled: boolean; alreadyResolved?: boolean; payload?: Record<string, unknown> } {
    const worker = this.workers.get(sessionId);
    if (!worker || worker.terminated) {
      throw new Error(`UI_REQUEST_WORKER_GONE: 会话进程未运行，无法回复扩展对话框 (${sessionId})`);
    }
    const entry = worker.pendingUiRequests.get(requestId);
    if (!entry) {
      return { handled: false, alreadyResolved: true };
    }
    worker.pendingUiRequests.delete(requestId);
    worker.lastActiveAt = Date.now();
    if (entry.timeoutTimer) {
      clearTimeout(entry.timeoutTimer);
    }

    let wire: Record<string, unknown>;
    if (response.cancelled) {
      wire = { type: 'extension_ui_response', id: requestId, cancelled: true };
    } else if (entry.kind === 'confirm') {
      wire = {
        type: 'extension_ui_response',
        id: requestId,
        confirmed: Boolean(response.confirmed ?? response.value)
      };
    } else {
      wire = {
        type: 'extension_ui_response',
        id: requestId,
        value: response.value !== undefined && response.value !== null ? String(response.value) : ''
      };
    }

    if (!this.forceMock) {
      const proc = worker.proc;
      if (!canSend(proc)) {
        this.onUiRequestResolved?.({ sessionId, requestId });
        throw new Error(`PI_PROCESS_UNAVAILABLE: Pi 进程已退出，无法写入扩展对话框回复 (${sessionId})`);
      }
      if (!this.writeToWorker(worker, proc, JSON.stringify(wire))) {
        this.onUiRequestResolved?.({ sessionId, requestId });
        throw new Error('PI_PIPE_ERROR: 无法写入扩展对话框回复');
      }
      worker.lastProgressAt = Date.now();
    }

    this.onUiRequestResolved?.({ sessionId, requestId });
    return { handled: true, payload: wire };
  }

  async queryCtxStatus(
    sessionId: string | undefined,
    cwd: string | (() => string),
    opts: { refresh?: boolean } = {}
  ): Promise<CtxStatusResult> {
    const signal = this.getShutdownSignal?.();
    signal?.throwIfAborted();
    const installed = isMagicContextInstalled(this.agentDir) || this.forceMock;
    if (!installed) {
      return buildCtxStatusResult({
        installed: false,
        sessionId: sessionId ?? null
      });
    }

    const dbSnapshot = await readMagicContextFromDb({
      sessionId: sessionId ?? null,
      statusLine: sessionId ? this.workers.get(sessionId)?.lastMagicStatusLine : undefined
    });

    if (!sessionId) {
      return buildCtxStatusResult({
        installed: true,
        sessionId: null,
        dbSnapshot
      });
    }

    const observe = () => this.indexer.observeCtxStatus(sessionId, signal);
    let observation = await observe();
    const existingWorker = this.workers.get(sessionId);
    if (!observation.present && !existingWorker) throw new SessionNotFoundError(sessionId);
    const before = observation.status;

    // When Magic Context's SQLite DB is present (real Pi + @cortexkit/pi-magic-context),
    // reading it directly is instant (< 5ms), works during active turns, and avoids Pi 1.10
    // headless RPC /ctx-status dialog no-op stalls.
    if (dbSnapshot) {
      return buildCtxStatusResult({
        installed: true,
        sessionId,
        entry: before.entry,
        dbSnapshot,
        fallbackText: existingWorker?.lastCtxStatusNotify?.text,
        statusLine: existingWorker?.lastMagicStatusLine
      });
    }

    const shouldRefresh = opts.refresh !== false && (!existingWorker || !existingWorker.running);

    if (shouldRefresh) {
      const prevNotifyAt = existingWorker?.lastCtxStatusNotify?.receivedAt ?? 0;
      try {
        // A passive status read never starts Pi or needs its working tree.
        const dir = typeof cwd === 'function' ? cwd() : cwd;
        await this.sendRpc(sessionId, dir, { type: 'prompt', message: '/ctx-status' });
      } catch (err) {
        return buildCtxStatusResult({
          installed: true,
          sessionId,
          entry: before.entry,
          statusLine: existingWorker?.lastMagicStatusLine,
          error: err instanceof Error ? err.message : String(err)
        });
      }

      const deadline = Date.now() + 2600;
      while (Date.now() < deadline) {
        signal?.throwIfAborted();
        const w = this.workers.get(sessionId);
        const hasNewNotify = Boolean(w?.lastCtxStatusNotify && w.lastCtxStatusNotify.receivedAt > prevNotifyAt);
        if (hasNewNotify || observation.changed()) {
          observation = await observe();
        }
        const current = observation.status;
        const hasNewEntry =
          current.entry &&
          (current.count > before.count ||
            (current.entry.timestamp ?? 0) > (before.entry?.timestamp ?? 0));
        if (hasNewEntry || hasNewNotify) {
          return buildCtxStatusResult({
            installed: true,
            sessionId,
            entry: current.entry,
            fallbackText: hasNewNotify ? w?.lastCtxStatusNotify?.text : undefined,
            statusLine: w?.lastMagicStatusLine
          });
        }
        await new Promise((r) => setTimeout(r, 120));
      }
    }

    // Re-resolve on timeout too. Other files may now claim the same ID.
    const after = shouldRefresh ? (await observe()).status : before;
    const w = this.workers.get(sessionId);
    return buildCtxStatusResult({
      installed: true,
      sessionId,
      entry: after.entry,
      fallbackText: w?.lastCtxStatusNotify?.text,
      statusLine: w?.lastMagicStatusLine
    });
  }

  private writeToWorker(worker: WorkerEntry, proc: ChildProcessWithoutNullStreams, line: PiCommand): boolean {
    const fail = (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      this.failAndRemoveWorker(worker, `PI_PIPE_ERROR: 写入 Pi 管道失败 (${message})`, { emitError: true });
    };
    if (worker.writing || typeof line !== 'string') {
      const active = () => !worker.terminated && worker.proc === proc;
      const send = () => writeParts(proc.stdin, line, active);
      const pending = (worker.writing ?? Promise.resolve()).then(send).catch(fail);
      worker.writing = pending;
      void pending.then(() => {
        if (worker.writing === pending) worker.writing = undefined;
      });
      return true;
    }
    try {
      // A false return from write() is backpressure, not a delivery failure.
      proc.stdin.write(line + '\n', err => { if (err) fail(err); });
      return !worker.terminated;
    } catch (err) {
      fail(err);
      return false;
    }
  }

  // A quiet model or tool may be healthy for minutes, and resuming a huge JSONL
  // file can delay Pi's very first stdout line. Ask Pi for its state before
  // reclaiming a slot, and never time out a user confirmation dialog.
  private watchWorker(worker: WorkerEntry): void {
    if (worker.watchdog || !worker.proc || worker.terminated) return;
    const proc = worker.proc;
    const active = () => worker.proc === proc && !worker.terminated && this.hasPiWork(worker);
    const coldBootBonus = () =>
      !worker.hasResponded && worker.sessionFileSize > 10 * 1024 * 1024
        ? Math.min(90_000, Math.floor(worker.sessionFileSize / (2 * 1024 * 1024)) * 1000)
        : 0;
    const check = () => {
      worker.watchdog = undefined;
      if (!active()) return;
      const baseGrace = worker.running || worker.compacting ? Math.max(this.rpcIdleMs, 120_000) : this.rpcIdleMs;
      const grace = baseGrace + coldBootBonus();
      const quiet = Date.now() - (worker.lastProgressAt ?? Date.parse(worker.createdAt));
      if (worker.pendingUiRequests.size || quiet < grace) {
        worker.watchdog = setTimeout(check, worker.pendingUiRequests.size ? this.rpcIdleMs : grace - quiet);
      } else {
        const since = worker.lastProgressAt;
        const probe = { id: `health-${worker.rpcSeq++}`, idle: false };
        worker.healthProbe = probe;
        if (!this.writeToWorker(worker, proc, JSON.stringify({ type: 'get_state', id: probe.id }))) return;
        worker.watchdog = setTimeout(() => {
          worker.watchdog = undefined;
          const idle = worker.healthProbe === probe && probe.idle;
          worker.healthProbe = undefined;
          if (!active()) return;
          // A responsive event loop can keep answering probes forever after
          // dropping a control reply or a promised start. Never replay a write.
          const stalled = idle && (worker.awaitingAgentStart || worker.pendingRpc.size > 0) && this.idleExceptControls(worker);
          worker.idleConfirmations = stalled ? worker.idleConfirmations + 1 : 0;
          if (worker.idleConfirmations >= IDLE_CONFIRMATIONS) {
            this.failAndRemoveWorker(worker, 'PI_WORKER_TIMEOUT: Pi 多次报告空闲但未返回操作结果，已释放会话名额', { emitError: true });
            return;
          }
          if (worker.lastProgressAt !== since || worker.pendingUiRequests.size) {
            this.watchWorker(worker);
            return;
          }
          this.failAndRemoveWorker(worker, 'PI_WORKER_TIMEOUT: Pi 进程长时间无响应，已释放会话名额', { emitError: true });
        }, this.probeMs);
      }
      worker.watchdog?.unref();
    };
    worker.watchdog = setTimeout(check, this.rpcIdleMs + coldBootBonus());
    worker.watchdog.unref();
  }

  async sendRpc(
    sessionId: string,
    cwd: string,
    payload: Record<string, unknown>,
    opts?: { create?: boolean }
  ): Promise<unknown> {
    const worker = this.ensureWorker(sessionId, cwd, { ...opts, write: SESSION_WRITES.has(String(payload.type)) });
    if (this.forceMock && worker.mockMode) {
      const result = this.handleMockRpc(worker, payload);
      if (payload.type === 'prompt') recordSessionSize(worker);
      return result;
    }

    const proc = worker.proc;
    if (worker.terminated || !canSend(proc)) {
      this.failAndRemoveWorker(worker, 'PI_PROCESS_UNAVAILABLE: Pi 进程未运行或已退出', { emitError: false });
      throw new Error('PI_PROCESS_UNAVAILABLE: Pi 进程未运行或已退出');
    }

    const id = `rpc-${worker.rpcSeq++}`;
    const raw = encodePiCommand(payload, id);
    const compact = payload.type === 'compact';
    const completed = worker.completedRuns;
    const prompt = payload.type === 'prompt';
    return new Promise((resolve, reject) => {
      if (!this.hasPiWork(worker)) {
        // Don't inherit the previous run's much longer streaming timer.
        clearTimeout(worker.watchdog);
        worker.watchdog = undefined;
        worker.lastProgressAt = Date.now();
      }
      worker.healthProbe = undefined;
      worker.idleConfirmations = 0;
      if (compact) worker.compacting = true;
      worker.pendingRpc.set(id, {
        control: CONTROL_RPCS.has(String(payload.type)),
        resolve: data => {
          if (compact) worker.compacting = false;
          // Pi acknowledges preflight before agent_start handlers finish.
          // Transfer the reservation before notifying observers. A late
          // response after the terminal event must not reopen a finished run.
          if (prompt && !worker.running && worker.completedRuns === completed &&
              (data as { disposition?: unknown } | undefined)?.disposition === 'started') {
            worker.running = true;
            worker.awaitingAgentStart = true;
            this.watchWorker(worker);
          }
          resolve(data);
        },
        reject: err => {
          if (compact) worker.compacting = false;
          reject(err);
        }
      });
      this.onPendingRpcChange?.();
      this.watchWorker(worker);
      this.writeToWorker(worker, proc, raw);
    });
  }

  private handleMockRpc(worker: WorkerEntry, payload: Record<string, unknown>): unknown {
    const type = String(payload.type || '');
    if (type === 'get_commands') {
      const cmds = this.getCachedCommands(worker.cwd);
      return { commands: cmds };
    }
    if (type === 'prompt') {
      const message = String(payload.message || '');
      // Honor Magic Context / extension handled disposition immediately without entering running state
      if (message.startsWith('/ctx-')) {
        if (message.trim() === '/ctx-status') {
          const mockText = [
            'Magic Context Status',
            'Context: 14.2% of usable context (18,176 / 128,000 tokens)',
            'Cache lifetime: 5m (default)',
            'Automatic compression: at 65.0% of usable context',
            'History compression: Ready · 2 history blocks',
            'Reclaimable: none',
            'Memory: 3 memories · 1 notes',
            'Search indexing: Off',
            'Window source: model metadata; denominator: 128000 tokens'
          ].join('\n');
          const customLine = JSON.stringify({
            type: 'custom',
            customType: 'ctx-status',
            timestamp: new Date().toISOString(),
            data: {
              title: '/ctx-status',
              text: mockText,
              level: 'info',
              details: {
                sessionId: worker.sessionId,
                activeTags: 8,
                droppedTags: 2,
                totalBytes: 42800,
                pendingOps: 0,
                compartmentCount: 2,
                lastCompartmentRange: '1-6',
                memoryCount: 3,
                noteCount: 1,
                dreamer: { enabled: false, scheduleSummary: null, lastRunAt: null },
                historian: { runs: 2, inProgress: false, lastFailureAt: null, lastError: null, failureCount: 0 }
              }
            }
          });
          fs.appendFileSync(worker.sessionFile, customLine + '\n', 'utf8');
        }
        this.emitEvent(worker, {
          type: 'extension_notify',
          level: 'info',
          message: `已执行扩展命令 ${message}（disposition: handled）`
        });
        return { disposition: 'handled' };
      }
      if (worker.running && payload.streamingBehavior === 'followUp') {
        return { disposition: 'queued' };
      }
      worker.running = true;
      const userLine = JSON.stringify({
        type: 'message',
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: message }
      });
      fs.appendFileSync(worker.sessionFile, userLine + '\n', 'utf8');

      this.emitEvent(worker, { type: 'agent_start' });
      const replyText = `已收到指令：\`${attachmentSummary(originalPrompt(message))}\`\n\n当前宿主未检测到本机 \`pi\` 二进制文件（或处于测试模式），已通过 E2EE 通道完整走通 \`pi-go-host\` 会话池与 \`EventRingBuffer\` 回放。安装 \`@mariozechner/pi-coding-agent\` 后将自动拉起真实 \`pi --mode rpc\`。`;
      this.emitEvent(worker, {
        type: 'message_delta',
        delta: replyText
      });
      const asstLine = JSON.stringify({
        type: 'message',
        timestamp: new Date().toISOString(),
        message: { role: 'assistant', content: replyText }
      });
      fs.appendFileSync(worker.sessionFile, asstLine + '\n', 'utf8');
      worker.running = false;
      this.emitEvent(worker, { type: 'agent_end' });
      return { disposition: 'started' };
    }
    if (type === 'abort') {
      worker.running = false;
      this.emitEvent(worker, { type: 'agent_end', aborted: true });
      return { aborted: true };
    }
    if (type === 'set_session_name') {
      const infoLine = JSON.stringify({
        type: 'session_info',
        timestamp: new Date().toISOString(),
        name: String(payload.name || '')
      });
      fs.appendFileSync(worker.sessionFile, infoLine + '\n', 'utf8');
      return { ok: true };
    }
    return { ok: true };
  }

  // A write error or a watchdog timeout is not proof that the old process
  // exited. Block the failed session until the OS confirms exit, while
  // releasing its worker slot for unrelated sessions immediately.
  private retireProcess(sessionId: string, proc: ChildProcessWithoutNullStreams, failed: boolean): void {
    const pending = this.exiting.get(sessionId) ?? new Set<Promise<void>>();
    this.exiting.set(sessionId, pending);
    if (failed) this.awaitingFileStop.add(sessionId);
    const exited = new Promise<void>(resolve => {
      const done = () => {
        proc.off('exit', done);
        proc.off('close', done);
        pending.delete(exited);
        if (!pending.size) this.exiting.delete(sessionId);
        if (failed) {
          this.awaitingFileStop.delete(sessionId);
          this.onPendingRpcChange?.();
        }
        resolve();
      };
      proc.once('exit', done);
      proc.once('close', done);
    });
    pending.add(exited);
    try {
      proc.stdin.end();
    } catch {
      // A broken input pipe must not prevent signalling the child.
    }
    try {
      if (!proc.killed) proc.kill('SIGTERM');
    } catch {
      // Keep tracking the process until exit, even if the signal failed.
    }
  }

  /** Graceful shutdown: stdin EOF + SIGTERM (never violent SIGKILL) */
  stopWorkerGracefully(sessionId: string, opts?: { discardUnmaterialized?: boolean }): void {
    const worker = this.workers.get(sessionId);
    if (!worker) return;
    this.failAndRemoveWorker(worker, 'PI_WORKER_STOPPED: Pi 会话进程已被主动停止', {
      requestedStop: true,
      emitError: false,
      discardUnmaterialized: opts?.discardUnmaterialized
    });
  }

  isStoppingForFileChange(sessionId: string): boolean {
    return this.awaitingFileStop.has(sessionId);
  }

  /** A timeout fails the operation, but keeps the session blocked until actual exit. */
  async stopWorkerAndWait(
    sessionId: string, timeoutMs = 2000, opts?: { discardUnmaterialized?: boolean }
  ): Promise<void> {
    if (this.isStoppingForFileChange(sessionId)) throw new Error('SESSION_BUSY: 正在等待 Pi 会话进程退出');
    this.awaitingFileStop.add(sessionId);
    const release = () => {
      this.awaitingFileStop.delete(sessionId);
      this.onPendingRpcChange?.();
    };
    const worker = this.workers.get(sessionId);
    if (worker?.running) {
      worker.running = false;
      this.emitEvent(worker, { type: 'agent_end', aborted: true });
    }
    this.stopWorkerGracefully(sessionId, opts);
    const pending = this.exiting.get(sessionId);
    if (!pending?.size) {
      release();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(pending).then(release),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('PI_STOP_TIMEOUT: Pi 会话进程尚未退出，未修改会话文件')), timeoutMs);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Only check at the start of a client operation. Internal RPCs (for
  // example fork + get_state) must finish on the same process.
  releaseForPendingReload(sessionId: string): void {
    const worker = this.workers.get(sessionId);
    if (!worker?.reloadPending || !this.isIdle(worker)) return;
    if (!this.prepareForRelease(worker)) throw new SessionFileChangedError();
    this.stopWorkerGracefully(sessionId);
  }

  /** Finish active turns on the old profile. Load the latest profile on next use. */
  recycleIdleWorkers(): { recycled: number; activeRunning: number } {
    this.commandCache.clear();
    let recycled = 0;
    let activeRunning = 0;
    for (const worker of [...this.workers.values()]) {
      if (worker.terminated) continue;
      if (!this.isIdle(worker) || !this.prepareForRelease(worker)) {
        worker.reloadPending = true;
        activeRunning += 1;
        continue;
      }
      this.stopWorkerGracefully(worker.sessionId);
      recycled += 1;
    }
    return { recycled, activeRunning };
  }

  async stopAll(): Promise<void> {
    for (const id of [...this.workers.keys()]) {
      this.stopWorkerGracefully(id);
    }
    // A signal does not release a Windows working directory immediately.
    // Include processes retired by eviction or restart before this shutdown.
    const pending = Array.from(this.exiting.values()).flatMap(group => [...group]);
    if (!pending.length) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(pending),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, 2000);
          timer.unref();
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
