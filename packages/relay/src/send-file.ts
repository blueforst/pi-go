import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';

interface FileSpan {
  start: number;
  length: number;
  status: 200 | 206 | 416;
  contentRange?: string;
}

// Serve one byte range. Ignore unknown units, multiple ranges and If-Range
// without a validator so a client can fall back to the complete response.
function fileSpan(size: number, range?: string): FileSpan {
  const request = range && /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!request || (!request[1] && !request[2])) return { status: 200, start: 0, length: size };
  const start = request[1] ? Number(request[1]) : Math.max(0, size - Number(request[2]));
  const end = request[1] && request[2] ? Math.min(size - 1, Number(request[2])) : size - 1;
  if (start > end) return { status: 416, start: 0, length: 0, contentRange: 'bytes */' + size };
  return { status: 206, start, length: end - start + 1, contentRange: `bytes ${start}-${end}/${size}` };
}

/**
 * Read metadata and bytes from the same open file. A deployment can replace
 * the path at any point, even while a client is downloading the old build.
 */
export async function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  filename: string,
  writeHeaders: (span: FileSpan) => void,
  onFailure: (status: 404 | 503) => void,
  allowRanges = false
): Promise<void> {
  let file: FileHandle | undefined;
  try {
    file = await fs.promises.open(filename, 'r');
    const stat = await file.stat();
    if (res.destroyed) return;
    if (!stat.isFile()) return onFailure(404);

    const range = allowRanges && req.method === 'GET' && !req.headers['if-range'] ? req.headers.range : undefined;
    const span = fileSpan(stat.size, range);
    writeHeaders(span);
    if (req.method === 'HEAD' || span.length === 0) {
      res.end();
      return;
    }
    const stream = file.createReadStream({ start: span.start, end: span.start + span.length - 1 });
    // Truncating a file in place can cause EOF without a read error. Do not
    // leave a keep-alive connection awaiting bytes from the next response.
    stream.once('end', () => {
      if (stream.bytesRead !== span.length) res.destroy();
    });
    // Also closes the read stream promptly if the client cancels a download.
    await pipeline(stream, res);
  } catch (err) {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const code = (err as NodeJS.ErrnoException).code;
    onFailure(code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR' ? 404 : 503);
  } finally {
    await file?.close().catch(() => {});
  }
}
