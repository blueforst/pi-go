import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { UpdateArtifactEntry } from '@pi-go/protocol';

export const MAX_UPLOAD_ARTIFACT_BYTES = 256 * 1024 * 1024;
const BLOCK_BYTES = 256 * 1024;
const PARTIAL = /^\.pigo-upload-[0-9a-f-]{36}\.part$/;

function partialPath(dir: string): string {
  return path.join(dir, '.pigo-upload-' + randomUUID() + '.part');
}

function discard(file: string): void {
  try { fs.rmSync(file, { force: true }); } catch { /* pruned after restart */ }
}

export function writeFileAtomic(file: string, content: string | Uint8Array): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const partial = partialPath(dir);
  try {
    fs.writeFileSync(partial, content, { flag: 'wx', mode: 0o644 });
    fs.renameSync(partial, file);
  } catch (error) {
    discard(partial);
    throw error;
  }
}

// Keep a restorable copy of the old rollback slot before replacing it.
// A failed write (including ENOSPC) can then be undone with a rename.
export function writeReleaseFiles(dir: string, next: string, backup?: string): void {
  const current = path.join(dir, 'manifest.json');
  if (backup === undefined) return writeFileAtomic(current, next);
  const previous = path.join(dir, 'manifest.prev.json');
  // Keep the recovery copy outside the upload scavenger's namespace. If
  // restoring it also fails, an administrator can still recover the slot.
  const saved = path.join(dir, '.manifest-prev-' + randomUUID() + '.bak');
  let copied = false;
  try {
    fs.copyFileSync(previous, saved, fs.constants.COPYFILE_EXCL);
    copied = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    writeFileAtomic(previous, backup);
  } catch (error) {
    if (copied) discard(saved);
    throw error;
  }
  try {
    writeFileAtomic(current, next);
  } catch (error) {
    if (copied) {
      try {
        fs.renameSync(saved, previous);
      } catch (restoreError) {
        throw new AggregateError([error, restoreError],
          'Failed to restore rollback slot. Previous manifest saved in ' + path.basename(saved));
      }
    } else {
      fs.unlinkSync(previous);
    }
    throw error;
  }
  if (copied) discard(saved);
}

export class HttpPayloadTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Payload exceeds maximum limit of ${limitBytes} bytes`);
  }
}

export function checkUploadSize(size: number): void {
  if (size > MAX_UPLOAD_ARTIFACT_BYTES) throw new HttpPayloadTooLargeError(MAX_UPLOAD_ARTIFACT_BYTES);
  if (!size) throw new Error('Update artifact is empty');
}

// A process crash can leave an uncommitted file. Never touch published
// artifacts, recent transfers, or any other application's temporary files.
export async function prunePartialUploads(dir: string): Promise<void> {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const entries = await fs.promises.opendir(dir);
  for await (const entry of entries) {
    if (!entry.isFile() || !PARTIAL.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    const stat = await fs.promises.stat(file).catch(() => null);
    if (stat && stat.mtimeMs < cutoff) await fs.promises.unlink(file).catch(() => {});
  }
}

// Keep the upload hidden on the destination filesystem until the complete
// request, checksum, and current manifest references have all been checked.
export async function stageUpload<T>(
  file: string, chunks: AsyncIterable<Uint8Array>, signal: AbortSignal | undefined,
  prepare: (size: number, sha256: string) => T
): Promise<T> {
  signal?.throwIfAborted();
  const dir = path.dirname(file);
  await fs.promises.mkdir(dir, { recursive: true });
  const partial = partialPath(dir);
  const handle = await fs.promises.open(partial, 'wx', 0o644);
  const hash = createHash('sha256');
  let size = 0;
  try {
    try {
      for await (const chunk of chunks) {
        signal?.throwIfAborted();
        size += chunk.byteLength;
        if (size > MAX_UPLOAD_ARTIFACT_BYTES) throw new HttpPayloadTooLargeError(MAX_UPLOAD_ARTIFACT_BYTES);
        hash.update(chunk);
        await handle.writeFile(chunk);
      }
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    checkUploadSize(size);
    const result = prepare(size, hash.digest('hex'));
    // No yield between the last reference check and the atomic rename.
    fs.renameSync(partial, file);
    return result;
  } catch (err) {
    await fs.promises.unlink(partial).catch(() => {});
    throw err;
  }
}

export type LocalArtifacts = Map<string, UpdateArtifactEntry>;

function revision(file: string, entry: UpdateArtifactEntry): string {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) {
    throw new Error(`Referenced artifact not found on Relay: ${entry.url} (upload artifact before manifest)`);
  }
  if (stat.size !== BigInt(entry.size)) {
    throw new Error(`Artifact size mismatch for ${path.basename(file)}: manifest=${entry.size}, disk=${stat.size}`);
  }
  return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(':');
}

function verifyDigest(file: string, entry: UpdateArtifactEntry, actual: string): void {
  if (actual !== entry.sha256.toLowerCase()) {
    throw new Error(`Artifact SHA-256 mismatch for ${path.basename(file)}: manifest=${entry.sha256}, disk=${actual}`);
  }
}

// HTTP publishers may overlap with a different upload, withdrawal or rollback.
// Check every file again at the point of publication, including files hashed first.
export async function verifyArtifacts<T>(
  files: LocalArtifacts, commit: () => T, signal?: AbortSignal
): Promise<T> {
  const versions = new Map<string, string>();
  for (const [file, entry] of files) {
    signal?.throwIfAborted();
    versions.set(file, revision(file, entry));
    const hash = createHash('sha256');
    const stream = fs.createReadStream(file, { highWaterMark: BLOCK_BYTES, signal });
    for await (const chunk of stream) hash.update(chunk);
    verifyDigest(file, entry, hash.digest('hex'));
  }
  signal?.throwIfAborted();
  for (const [file, entry] of files) {
    if (revision(file, entry) !== versions.get(file)) {
      throw new Error(`Artifact changed during publication: ${path.basename(file)}. Retry the release.`);
    }
  }
  return commit();
}

// Preserve the synchronous local store API for offline publishing tools.
export function verifyArtifactsSync(files: LocalArtifacts): void {
  if (!files.size) return;
  const buffer = Buffer.allocUnsafe(BLOCK_BYTES);
  for (const [file, entry] of files) {
    revision(file, entry);
    const hash = createHash('sha256');
    const fd = fs.openSync(file, 'r');
    try {
      for (;;) {
        const n = fs.readSync(fd, buffer);
        if (!n) break;
        hash.update(buffer.subarray(0, n));
      }
    } finally {
      fs.closeSync(fd);
    }
    verifyDigest(file, entry, hash.digest('hex'));
  }
}
