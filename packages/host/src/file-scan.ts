import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToHost } from 'node:timers/promises';

type FileError = (file: string, error: unknown) => void;
interface WalkOptions {
  maxDepth: number;
  suffix?: string;
  exclude?: ReadonlySet<string>;
  onError?: FileError;
}

/** Do not follow symlinks. Preserve the same depth-first order in both
 * synchronous lookups and background scans. */
export function* regularFiles(dir: string, options: WalkOptions, depth = 0): Generator<string> {
  if (depth > options.maxDepth) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    options.onError?.(dir, error);
    return;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (options.exclude?.has(file)) continue;
    if (entry.isDirectory()) {
      yield* regularFiles(file, options, depth + 1);
    } else if (entry.isFile() && (!options.suffix || entry.name.endsWith(options.suffix))) {
      yield file;
    }
  }
}

const BATCH_SIZE = 64;
const SLICE_MS = 6;

type OpenScan<T> = (pause: () => boolean) => Generator<void, T> | undefined;

/** Independent sessions share a bounded number of open files and CPU slices.
 * One large history should leave room for a second reader. */
export class ForegroundFileScans {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  async run<T>(open: OpenScan<T>, signal?: AbortSignal): Promise<T | undefined> {
    signal?.throwIfAborted();
    if (this.active < 2) this.active++;
    else await new Promise<void>(resolve => this.waiting.push(resolve));
    try {
      return await scanInSlices(open, signal);
    } finally {
      const next = this.waiting.shift();
      if (next) setImmediate(next);
      else this.active--;
    }
  }
}

/** Leaving the loop on cancellation closes the nested file iterator too. */
async function scanInSlices<T>(open: OpenScan<T>, signal?: AbortSignal): Promise<T | undefined> {
  signal?.throwIfAborted();
  let until = performance.now() + SLICE_MS;
  let result: T | undefined;
  function* read() {
    const scan = open(() => performance.now() >= until);
    if (scan) result = yield* scan;
  }
  for (const _ of read()) {
    await yieldToHost();
    signal?.throwIfAborted();
    until = performance.now() + SLICE_MS;
  }
  return result;
}

export function* fileBatches(files: Iterable<string>) {
  let batch: string[] = [];
  for (const file of files) {
    batch.push(file);
    if (batch.length === BATCH_SIZE) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}

export function statBatch(files: string[]) {
  return Promise.allSettled(files.map(file => fs.promises.lstat(file)));
}

/** Keep callbacks in directory order. On Windows overlap slow stat calls
 * in bounded batches. For fast local filesystems avoid a promise per file.
 * Visitors parsing a large file can yield without losing their read cursor. */
export async function scanFiles(
  files: Iterable<string>,
  visit: (file: string, stat: fs.Stats, pause: () => boolean) => void | Generator<void>,
  signal?: AbortSignal,
  onError?: FileError
) {
  if (signal?.aborted) return;
  let until = performance.now() + SLICE_MS;
  const pause = () => performance.now() >= until;
  for (const batch of fileBatches(files)) {
    const results = process.platform === 'win32' && batch.length > 8
      ? await statBatch(batch)
      : undefined;
    for (const [i, file] of batch.entries()) {
      if (pause()) {
        await yieldToHost();
        until = performance.now() + SLICE_MS;
      }
      if (signal?.aborted) return;
      try {
        const result = results?.[i];
        if (result?.status === 'rejected') throw result.reason;
        const stat = result?.value ?? fs.lstatSync(file);
        if (!stat.isFile()) continue;
        const scan = visit(file, stat, pause);
        if (scan) {
          for (const _ of scan) {
            await yieldToHost();
            if (signal?.aborted) return;
            until = performance.now() + SLICE_MS;
          }
        }
      } catch (error) {
        onError?.(file, error);
      }
    }
  }
}
