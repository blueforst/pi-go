import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { fileBatches, regularFiles, scanFiles, walkFiles } from './file-scan.js';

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
  users: number;
  preparing?: boolean;
}

// A different Pi process can add a duplicate ID to an already visited
// directory while a large library is being scanned. Only opening or editing
// sessions needs this extra check. Never keep the stamps across operations.
async function directoriesChanged(stamps: Map<string, fs.Stats>, signal?: AbortSignal) {
  for (const dirs of fileBatches(stamps.keys())) {
    signal?.throwIfAborted();
    const after = await Promise.allSettled(dirs.map(dir => fs.promises.stat(dir)));
    if (after.some((item, i) => {
      if (item.status === 'rejected') return true;
      const prev = stamps.get(dirs[i]!)!;
      const now = item.value;
      return prev.dev !== now.dev || prev.ino !== now.ino || prev.mtimeMs !== now.mtimeMs ||
        prev.ctimeMs !== now.ctimeMs;
    })) return true;
  }
  return false;
}

export class SessionLookup {
  private readonly filesOptions = { maxDepth: 3, suffix: '.jsonl' };
  private waiting?: Batch;
  private tail = Promise.resolve();
  private readonly active = new Set<Batch>();
  private selection?: { id: string; result: SessionFileLookupResult };

  constructor(
    private readonly root: string,
    private readonly header: (file: string, stat: fs.Stats) => SessionHeader
  ) {}

  files(onError?: (file: string, error: unknown) => void) {
    return regularFiles(this.root, { ...this.filesOptions, onError });
  }

  walk(onError?: (file: string, error: unknown) => void, onDirectory?: (dir: string) => void) {
    return walkFiles(this.root, { ...this.filesOptions, onError, onDirectory });
  }

  invalidate(id: string) {
    // A write by one of the callers in a completed batch need not restart
    // the other callers' lookups for unrelated IDs.
    if (this.selection?.id === id) this.selection = undefined;
    for (const batch of this.active) batch.matches.byId.delete(id);
  }

  /** Outside the synchronous part of a prepared operation, always start fresh. */
  resolve(id: string): SessionFileLookupResult {
    const selected = this.selection;
    if (selected?.id === id) return selected.result;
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

  /** Share the directory scan between cwd checks and opening Pi. A returned
   * Promise MUST NOT extend the scope past the operation's first await. */
  withSelection<T>(id: string, run: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.select(id, signal, result => {
      const previous = this.selection;
      this.selection = { id, result };
      try {
        return run();
      } finally {
        this.selection = previous;
      }
    }, true);
  }

  forRead(id: string, signal?: AbortSignal): Promise<SessionFileLookupResult> {
    return this.select(id, signal, result => result);
  }

  /** Batch lookups arriving in the same turn. Once a scan begins, subsequent
   * calls queue a fresh scan, so they cannot reuse an older directory view. */
  private async select<T>(
    id: string, signal: AbortSignal | undefined, apply: (result: SessionFileLookupResult) => T | Promise<T>,
    preparing = false, retry = true
  ): Promise<T> {
    signal?.throwIfAborted();
    if (!this.waiting || this.waiting.signal !== signal) {
      const matches = new Matches();
      const ready = this.tail.then(async () => {
        await yieldToHost();
        if (this.waiting === batch) this.waiting = undefined;
        this.active.add(batch);
        const directories = new Map<string, fs.Stats>();
        const record = batch.preparing ? (dir: string) => directories.set(dir, fs.statSync(dir)) : undefined;
        await scanFiles(this.walk(matches.failed, record),
          (file, stat) => matches.add(file, this.header(file, stat)), signal, matches.failed);
        if (await directoriesChanged(directories, signal)) matches.byId.clear();
      });
      const batch: Batch = { matches, ready, signal, users: 0 };
      this.waiting = batch;
      this.tail = ready.catch(() => {});
    }
    const batch = this.waiting;
    if (preparing) batch.preparing = true;
    batch.matches.byId.set(id, []);
    batch.users++;
    try {
      await batch.ready;
    } finally {
      if (--batch.users === 0) this.active.delete(batch);
    }
    signal?.throwIfAborted();
    if (!batch.matches.byId.has(id)) {
      if (retry) return this.select(id, signal, apply, preparing, false);
      return apply(this.resolve(id));
    }
    const result = batch.matches.result(id);
    return apply(result.status === 'found' ? this.recheck(result.match) : result);
  }

  // A replacement or rename may have happened while scanning other
  // directories. Re-read the cwd even when the ID is unchanged.
  private recheck({ filePath, id }: ResolvedSessionFile): SessionFileLookupResult {
    try {
      const stat = fs.lstatSync(filePath);
      if (stat.isFile()) {
        const header = this.header(filePath, stat);
        if (!header.isSubagent && (header.headerId || path.basename(filePath, '.jsonl')) === id) {
          return { status: 'found', match: { id, filePath, cwd: header.headerCwd, hasHeaderId: !!header.headerId } };
        }
      }
    } catch {
      // Resolve afresh to distinguish a move, deletion or read failure.
    }
    return this.resolve(id);
  }
}
