import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SlashCommandInfo } from '@pi-go/protocol';
import { LineSplitter0x0A, ReadOnlySessionIndexer } from './jsonl-indexer.js';
import { EventRingBuffer, type BufferedSessionEvent, type ReplayResult } from './ring-buffer.js';

export type SessionEventListener = (sessionId: string, buffered: BufferedSessionEvent) => void;

interface WorkerEntry {
  sessionId: string;
  cwd: string;
  sessionFile: string;
  proc: ChildProcessWithoutNullStreams | null;
  mockMode: boolean;
  running: boolean;
  ring: EventRingBuffer;
  splitter: LineSplitter0x0A;
  lastActiveAt: number;
  pendingRpc: Map<string, { resolve: (data: unknown) => void; reject: (err: Error) => void }>;
  rpcSeq: number;
}

export class SessionPool {
  private readonly workers = new Map<string, WorkerEntry>();
  private readonly commandCache = new Map<string, SlashCommandInfo[]>();
  private readonly maxWorkers: number;
  private readonly piCommand: string;
  private readonly indexer: ReadOnlySessionIndexer;
  private readonly onEvent: SessionEventListener;
  private readonly forceMock: boolean;
  private readonly agentDir?: string;

  constructor(opts: {
    maxWorkers?: number;
    piCommand?: string;
    agentDir?: string;
    indexer: ReadOnlySessionIndexer;
    onEvent: SessionEventListener;
    forceMock?: boolean;
  }) {
    this.maxWorkers = opts.maxWorkers ?? 4;
    this.piCommand = opts.piCommand ?? 'pi';
    this.agentDir = opts.agentDir;
    this.indexer = opts.indexer;
    this.onEvent = opts.onEvent;
    this.forceMock = opts.forceMock ?? process.env.PIGO_MOCK_PI === '1';
  }

  getRunningSessionIds(): Set<string> {
    const out = new Set<string>();
    for (const [id, w] of this.workers) {
      if (w.running) out.add(id);
    }
    return out;
  }

  replay(sessionId: string, lastSeq: number): ReplayResult {
    const w = this.workers.get(sessionId);
    if (!w) return { mode: 'snapshot', minSeq: 1, maxSeq: 0 };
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
    const promptDirs = [path.join(os.homedir(), '.pi', 'agent', 'prompts')];
    const skillDirs = [path.join(os.homedir(), '.pi', 'agent', 'skills')];
    if (workspacePath) {
      promptDirs.push(path.join(workspacePath, '.pi', 'prompts'));
      skillDirs.push(path.join(workspacePath, '.pi', 'skills'));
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

  private evictIdleIfFull(): void {
    if (this.workers.size < this.maxWorkers) return;
    let oldestIdle: WorkerEntry | null = null;
    for (const w of this.workers.values()) {
      if (!w.running && (!oldestIdle || w.lastActiveAt < oldestIdle.lastActiveAt)) {
        oldestIdle = w;
      }
    }
    if (oldestIdle) {
      this.stopWorkerGracefully(oldestIdle.sessionId);
    }
  }

  private isCommandAvailable(cmd: string): boolean {
    if (path.isAbsolute(cmd) || cmd.includes(path.sep)) {
      try {
        fs.accessSync(cmd, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    }
    const pathEnv = process.env.PATH || '';
    const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
    for (const dir of pathEnv.split(path.delimiter)) {
      if (!dir) continue;
      for (const ext of exts) {
        const candidate = path.join(dir, `${cmd}${ext}`);
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
          return true;
        } catch {
          // continue searching PATH
        }
      }
    }
    return false;
  }

  ensureWorker(sessionId: string, cwd: string): WorkerEntry {
    const existing = this.workers.get(sessionId);
    if (existing) {
      existing.lastActiveAt = Date.now();
      return existing;
    }
    this.evictIdleIfFull();
    const sessionFile = this.indexer.ensureSessionFile(sessionId, cwd);
    const hasBinary = !this.forceMock && this.isCommandAvailable(this.piCommand);
    const worker: WorkerEntry = {
      sessionId,
      cwd,
      sessionFile,
      proc: null,
      mockMode: !hasBinary,
      running: false,
      ring: new EventRingBuffer(2000),
      splitter: new LineSplitter0x0A(),
      lastActiveAt: Date.now(),
      pendingRpc: new Map(),
      rpcSeq: 1
    };

    if (hasBinary) {
      try {
        // Magic Context guardrail §4.4: inherit MAGIC_CONTEXT_STORAGE_DIR and do NOT force auto_compaction
        const proc = spawn(this.piCommand, ['--mode', 'rpc', '--session', sessionFile], {
          cwd,
          env: {
            ...process.env,
            ...(this.agentDir ? { PI_CODING_AGENT_DIR: this.agentDir } : {})
          },
          stdio: ['pipe', 'pipe', 'pipe']
        });
        worker.proc = proc;

        let stderrBuf = '';
        proc.stderr.on('data', (chunk: Buffer) => {
          stderrBuf = `${stderrBuf}${chunk.toString('utf8')}`.slice(-2000);
        });
        proc.stdin.on('error', () => {
          worker.proc = null;
          worker.mockMode = true;
        });
        proc.stdout.on('data', (chunk: Buffer) => {
          for (const line of worker.splitter.push(chunk)) {
            this.handleWorkerLine(worker, line);
          }
        });
        proc.on('error', () => {
          // Graceful fallback to mock mode if `pi` binary fails to launch
          worker.proc = null;
          worker.mockMode = true;
        });
        proc.on('exit', (code) => {
          worker.proc = null;
          const wasRunning = worker.running;
          worker.running = false;
          const errDetail = stderrBuf.trim() || `Pi RPC process exited (code ${code ?? 'unknown'})`;
          for (const [, p] of worker.pendingRpc) {
            p.reject(new Error(errDetail));
          }
          worker.pendingRpc.clear();
          if (wasRunning || (code && code !== 0)) {
            this.emitEvent(worker, { type: 'agent_error', error: errDetail });
          }
        });
      } catch {
        worker.mockMode = true;
      }
    }

    this.workers.set(sessionId, worker);
    return worker;
  }

  private emitEvent(worker: WorkerEntry, event: Record<string, unknown>): void {
    const buffered = worker.ring.push(event);
    worker.lastActiveAt = Date.now();
    this.onEvent(worker.sessionId, buffered);
  }

  private handleWorkerLine(worker: WorkerEntry, line: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (parsed.type === 'response' && typeof parsed.id === 'string') {
      const pending = worker.pendingRpc.get(parsed.id);
      if (pending) {
        worker.pendingRpc.delete(parsed.id);
        if (parsed.success === false) {
          pending.reject(new Error(String(parsed.error || 'Pi RPC error')));
        } else {
          pending.resolve(parsed.data ?? parsed);
        }
      }
      return;
    }

    if (parsed.type === 'agent_start') worker.running = true;
    if (parsed.type === 'agent_end' || parsed.type === 'agent_settled') worker.running = false;
    this.emitEvent(worker, parsed);
  }

  async sendRpc(sessionId: string, cwd: string, payload: Record<string, unknown>): Promise<unknown> {
    const worker = this.ensureWorker(sessionId, cwd);
    if (worker.mockMode || !worker.proc) {
      return this.handleMockRpc(worker, payload);
    }

    const id = `rpc-${worker.rpcSeq++}`;
    return new Promise((resolve, reject) => {
      worker.pendingRpc.set(id, { resolve, reject });
      const raw = JSON.stringify({ ...payload, id }) + '\n';
      worker.proc!.stdin.write(raw, (err) => {
        if (err) {
          worker.pendingRpc.delete(id);
          reject(err);
        }
      });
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
      const replyText = `已收到指令：\`${message}\`\n\n当前宿主未检测到本机 \`pi\` 二进制文件（或处于测试模式），已通过 E2EE 通道完整走通 \`pi-go-host\` 会话池与 \`EventRingBuffer\` 回放。安装 \`@mariozechner/pi-coding-agent\` 后将自动拉起真实 \`pi --mode rpc\`。`;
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

  /** Graceful shutdown: stdin EOF + SIGTERM (never violent SIGKILL) */
  stopWorkerGracefully(sessionId: string): void {
    const worker = this.workers.get(sessionId);
    if (!worker) return;
    this.workers.delete(sessionId);
    if (worker.proc) {
      try {
        worker.proc.stdin.end();
        worker.proc.kill('SIGTERM');
      } catch {
        // ignore already-exited process
      }
    }
  }

  stopAll(): void {
    for (const id of [...this.workers.keys()]) {
      this.stopWorkerGracefully(id);
    }
  }
}
