import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export interface TarEntryInput {
  /** POSIX relative path (forward slashes, no leading slash or ..) */
  path: string;
  content: Uint8Array;
  mode?: number;
}

export interface ExtractTarOptions {
  maxTotalBytes?: number;
  maxFiles?: number;
}

const BLOCK_SIZE = 512;
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5_000;

function normalizeTarPath(raw: string): string {
  const cleaned = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\0') || /^[A-Za-z]:/.test(cleaned)) {
    throw new Error(`Unsafe tar entry path: ${raw}`);
  }
  const segments = cleaned.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) {
    throw new Error(`Empty tar entry path: ${raw}`);
  }
  for (const seg of segments) {
    if (seg === '..' || seg === '.') {
      throw new Error(`Path traversal segment in tar entry: ${raw}`);
    }
  }
  return segments.join('/');
}

function writeString(buf: Buffer, offset: number, length: number, value: string): void {
  const encoded = Buffer.from(value, 'utf8');
  encoded.copy(buf, offset, 0, Math.min(encoded.length, length));
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const str = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, '0');
  if (str.length > length - 1) {
    throw new Error(`Value ${value} overflows octal field of size ${length}`);
  }
  buf.write(str, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function createHeaderBlock(params: {
  name: string;
  prefix?: string;
  mode: number;
  size: number;
  mtimeSec: number;
  typeflag: string;
}): Buffer {
  const header = Buffer.alloc(BLOCK_SIZE, 0);
  writeString(header, 0, 100, params.name);
  writeOctal(header, 100, 8, params.mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, params.size);
  writeOctal(header, 136, 12, params.mtimeSec);
  header.fill(0x20, 148, 156); // checksum field spaces before calculation
  header[156] = params.typeflag.charCodeAt(0);
  writeString(header, 257, 6, 'ustar\0');
  writeString(header, 263, 2, '00');
  if (params.prefix) {
    writeString(header, 345, 155, params.prefix);
  }
  let sum = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) {
    sum += header[i]!;
  }
  const checksum = sum.toString(8).padStart(6, '0');
  header.write(checksum, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function splitUstarName(relPath: string): { name: string; prefix: string } | null {
  const bytes = Buffer.byteLength(relPath, 'utf8');
  if (bytes <= 100) return { name: relPath, prefix: '' };
  if (bytes > 255) return null;
  // Find rightmost slash where prefix <= 155 bytes and name <= 100 bytes
  for (let idx = relPath.lastIndexOf('/'); idx > 0; idx = relPath.lastIndexOf('/', idx - 1)) {
    const prefix = relPath.slice(0, idx);
    const name = relPath.slice(idx + 1);
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { name, prefix };
    }
  }
  return null;
}

function padBlock(data: Uint8Array): Buffer {
  const rem = data.byteLength % BLOCK_SIZE;
  if (rem === 0) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const out = Buffer.alloc(data.byteLength + (BLOCK_SIZE - rem), 0);
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 0);
  return out;
}

/**
 * Packs files into a deterministic POSIX ustar `.tar.gz` archive (supports paths > 100 bytes
 * via ustar prefix and GNU LongName `'L'` headers).
 */
export function packTarGz(entries: TarEntryInput[]): Buffer {
  const chunks: Buffer[] = [];
  const mtimeSec = Math.floor(Date.now() / 1000);
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));

  for (const entry of sorted) {
    const relPath = normalizeTarPath(entry.path);
    const split = splitUstarName(relPath);
    if (!split) {
      const longNameBuf = Buffer.from(`${relPath}\0`, 'utf8');
      chunks.push(
        createHeaderBlock({
          name: '././@LongLink',
          mode: 0o644,
          size: longNameBuf.byteLength,
          mtimeSec,
          typeflag: 'L'
        })
      );
      chunks.push(padBlock(longNameBuf));
    }
    const header = createHeaderBlock({
      name: split ? split.name : relPath.slice(0, 100),
      prefix: split ? split.prefix : '',
      mode: entry.mode ?? 0o644,
      size: entry.content.byteLength,
      mtimeSec,
      typeflag: '0'
    });
    chunks.push(header);
    if (entry.content.byteLength > 0) {
      chunks.push(padBlock(entry.content));
    }
  }

  // Two 512-byte zero blocks terminate a tar archive
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2, 0));
  return zlib.gzipSync(Buffer.concat(chunks), { level: 6 });
}

function readCString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul >= 0 ? nul : length).toString('utf8');
}

function readOctal(buf: Buffer, start: number, length: number): number {
  const raw = readCString(buf, start, length).trim();
  if (!raw) return 0;
  const parsed = parseInt(raw, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid octal field in tar header: "${raw}"`);
  }
  return parsed;
}

function parsePaxPath(data: Buffer): string | null {
  const text = data.toString('utf8');
  let cursor = 0;
  while (cursor < text.length) {
    const space = text.indexOf(' ', cursor);
    if (space < 0) break;
    const len = Number(text.slice(cursor, space));
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(space + 1, cursor + len).replace(/\n$/, '');
    if (record.startsWith('path=')) {
      return record.slice('path='.length);
    }
    cursor += len;
  }
  return null;
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < BLOCK_SIZE; i++) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

/**
 * Safely extracts a `.tar.gz` archive into `destDir`.
 * Rejects path traversal, absolute paths, symlinks, hardlinks, device nodes,
 * gzip bombs, and excessive file counts.
 */
export function extractTarGzSafely(
  tarGzBytes: Uint8Array,
  destDir: string,
  opts: ExtractTarOptions = {}
): string[] {
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  const tar = zlib.gunzipSync(tarGzBytes, { maxOutputLength: maxTotalBytes + 4 * 1024 * 1024 });

  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });

  const extracted: string[] = [];
  let totalBytes = 0;
  let offset = 0;
  let pendingLongName: string | null = null;

  while (offset + BLOCK_SIZE <= tar.byteLength) {
    if (isZeroBlock(tar, offset)) {
      offset += BLOCK_SIZE;
      continue;
    }

    const header = tar.subarray(offset, offset + BLOCK_SIZE);
    offset += BLOCK_SIZE;

    const rawName = readCString(header, 0, 100);
    const rawPrefix = readCString(header, 345, 155);
    const mode = readOctal(header, 100, 8) || 0o644;
    const size = readOctal(header, 124, 12);
    const typeflag = String.fromCharCode(header[156] || 0x30);

    if (offset + size > tar.byteLength) {
      throw new Error('Truncated tar entry payload');
    }
    const content = tar.subarray(offset, offset + size);
    const paddedSize = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    offset += paddedSize;

    if (typeflag === 'L') {
      pendingLongName = readCString(content, 0, content.byteLength);
      continue;
    }
    if (typeflag === 'x' || typeflag === 'g') {
      if (typeflag === 'x') {
        const paxPath = parsePaxPath(content);
        if (paxPath) pendingLongName = paxPath;
      }
      continue;
    }

    const combinedName = pendingLongName ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    pendingLongName = null;

    if (typeflag === '5') {
      // Directory entry
      if (combinedName === '.' || combinedName === './') continue;
      const rel = normalizeTarPath(combinedName.replace(/\/+$/, ''));
      const outDir = path.resolve(resolvedDest, rel);
      if (!outDir.startsWith(resolvedDest + path.sep)) {
        throw new Error(`Tar directory escapes destination: ${combinedName}`);
      }
      fs.mkdirSync(outDir, { recursive: true });
      continue;
    }

    if (typeflag !== '0' && typeflag !== '\0') {
      throw new Error(`Disallowed tar entry type "${typeflag}" for "${combinedName}" (links/devices rejected)`);
    }

    const relPath = normalizeTarPath(combinedName);
    totalBytes += size;
    if (totalBytes > maxTotalBytes) {
      throw new Error(`Archive exceeds maximum extracted size (${maxTotalBytes} bytes)`);
    }
    if (extracted.length + 1 > maxFiles) {
      throw new Error(`Archive exceeds maximum file count (${maxFiles})`);
    }

    const targetPath = path.resolve(resolvedDest, relPath);
    if (!targetPath.startsWith(resolvedDest + path.sep)) {
      throw new Error(`Tar file escapes destination: ${relPath}`);
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content, { mode: mode & 0o755 ? (mode & 0o755) | 0o600 : 0o644 });
    extracted.push(relPath);
  }

  return extracted;
}
