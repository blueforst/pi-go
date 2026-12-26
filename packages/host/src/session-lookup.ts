import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { regularFiles, scanFiles } from './file-scan.js';

export interface ResolvedSessionFile {
  filePath: string;
  id: string;
  cwd?: string;
  hasHeaderId: boolean;
}

export type SessionFileLookupResult =
  | { status: 'found'; match: ResolvedSessionFile }
  | { status: 'not_found' }
  | { status: 'conflict'; matches: ResolvedSessionFile[] }
  | { status: 'unreadable'; unreadablePaths: string[]; matches: ResolvedSessionFile[]; error: string };

interface SessionHeader {
  headerId?: string;
  headerCwd?: string;
  isSubagent: boolean;
}

/** Collect only requested IDs. Any unreadable file could conceal a duplicate. */
class Matches {
  readonly byId = new Map<string, ResolvedSessionFile[]>();
  private readonly unreadable = new Set<string>();
  private error?: string;

  add(file: string, header: SessionHeader) {
    if (header.isSubagent) return;
    const id = header.headerId || path.basename(file, '.jsonl');
    this.byId.get(id)?.push({
      filePath: file, id, cwd: header.headerCwd, hasHeaderId: Boolean(header.headerId)
    });
  }

  failed = (file: string, error: unknown) => {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return;
    this.unreadable.add(file);
    this.error ??= error instanceof Error ? error.message : String(error);
  };

  result(id: string): SessionFileLookupResult {
    const matches = this.byId.get(id)!;
    if (matches.length > 1) {
      matches.sort((a, b) => a.filePath.localeCompare(b.filePath));
      return { status: 'conflict', matches };
    }
    if (this.error !== undefined) {
      return { status: 'unreadable', unreadablePaths: [...this.unreadable].sort(), matches, error: this.error };
    }
    return matches.length ? { status: 'found', match: matches[0]! } : { status: 'not_found' };
  }
}

interface Batch {
  matches: Matches;
  ready: Promise<void>;
  signal?: AbortSignal;
  revision: number;
}

export class SessionLookup {
  private waiting?: Batch;
  private tail = Promise.resolve();
  private revision = 0;

  constructor(
    private readonly root: string,
    private readonly header: (file: string, stat: fs.Stats) => SessionHeader
  ) {}

  files(onError?: (file: string, error: unknown) => void) {
    return regularFiles(this.root, { maxDepth: 3, suffix: '.jsonl', onError });
  }

  invalidate() {
    this.revision++;
  }

  /** Mutations always resolve from scratch without yielding to other RPCs. */
  resolve(id: string): SessionFileLookupResult {
    const matches = new Matches();
    matches.byId.set(id, []);
    for (const file of this.files(matches.failed)) {
      try {
        const stat = fs.lstatSync(file);
        if (stat.isFile()) matches.add(file, this.header(file, stat));
      } catch (error) {
        matches.failed(file, error);
      }
    }
    return matches.result(id);
  }

  /** Batch reads arriving in the same turn. Once a scan begins, subsequent
   * calls queue a fresh scan, so they cannot reuse an older directory view. */
  async forRead(id: string, signal?: AbortSignal): Promise<SessionFileLookupResult> {
    signal?.throwIfAborted();
    if (!this.waiting || this.waiting.signal !== signal) {
      const matches = new Matches();
      const ready = this.tail.then(async () => {
        await yieldToHost();
        if (this.waiting === batch) this.waiting = undefined;
        batch.revision = this.revision;
        await scanFiles(this.files(matches.failed),
          (file, stat) => matches.add(file, this.header(file, stat)), signal, matches.failed);
      });
      const batch: Batch = { matches, ready, signal, revision: this.revision };
      this.waiting = batch;
      this.tail = ready.catch(() => {});
    }
    const batch = this.waiting;
    batch.matches.byId.set(id, []);
    await batch.ready;
    signal?.throwIfAborted();
    if (batch.revision !== this.revision) return this.resolve(id);
    const result = batch.matches.result(id);
    if (result.status === 'found') {
      // A replacement or rename may have happened while scanning other
      // directories. Never open a file that now belongs to a different ID.
      const file = result.match.filePath;
      try {
        const stat = fs.lstatSync(file);
        if (stat.isFile()) {
          const header = this.header(file, stat);
          if (!header.isSubagent && (header.headerId || path.basename(file, '.jsonl')) === id) return result;
        }
      } catch {
        // Resolve afresh to distinguish a move, deletion or read failure.
      }
      return this.resolve(id);
    }
    return result;
  }
}
