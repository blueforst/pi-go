import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';

/**
 * Read metadata and bytes from the same open file. A deployment can replace
 * the path at any point, even while a client is downloading the old build.
 */
export async function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  filename: string,
  writeHeaders: (size: number) => void,
  onFailure: (status: 404 | 503) => void
): Promise<void> {
  let file: FileHandle | undefined;
  try {
    file = await fs.promises.open(filename, 'r');
    const stat = await file.stat();
    if (res.destroyed) return;
    if (!stat.isFile()) return onFailure(404);

    writeHeaders(stat.size);
    if (req.method === 'HEAD' || stat.size === 0) {
      res.end();
      return;
    }
    const stream = file.createReadStream({ end: stat.size - 1 });
    // Truncating a file in place can cause EOF without a read error. Do not
    // leave a keep-alive connection awaiting bytes from the next response.
    stream.once('end', () => {
      if (stream.bytesRead !== stat.size) res.destroy();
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
