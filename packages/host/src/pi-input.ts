import { setImmediate as yieldToHost } from 'node:timers/promises';
import type { Writable } from 'node:stream';

const CHUNK = 256 * 1024;
type Image = Record<string, unknown> & { data: string };

function isImage(value: unknown): value is Image {
  return !!value && typeof value === 'object' && 'data' in value && typeof value.data === 'string';
}

// Non-ASCII text would otherwise force the entire base64 envelope into a
// two-byte JS string. Keep the normal wire format and escape each chunk.
export function encodePiCommand(payload: Record<string, unknown>, id: string) {
  const { images } = payload;
  if (payload.type !== 'prompt' || !Array.isArray(images) || !images.every(isImage) ||
      !images.some(image => image.data.length > CHUNK)) {
    return JSON.stringify({ ...payload, id });
  }

  // Serialize metadata before accepting the request. An invalid property
  // must not leave half a JSON object on the shared input pipe.
  const header = JSON.stringify({ ...payload, images: undefined, id }).slice(0, -1);
  const entries = images.map(({ data, ...meta }) => ({ data, meta: JSON.stringify(meta).slice(1, -1) }));
  return (function* () {
    yield header + ',"images":[';
    for (const [i, { data, meta }] of entries.entries()) {
      yield (i ? ',' : '') + '{' + (meta ? meta + ',' : '') + '"data":"';
      for (let pos = 0; pos < data.length; pos += CHUNK) {
        const chunk = data.slice(pos, pos + CHUNK);
        // Base64 never needs JSON escaping. Preserve nonstandard inputs too.
        yield /[^A-Za-z0-9+/=]/.test(chunk) ? JSON.stringify(chunk).slice(1, -1) : chunk;
      }
      yield '"}';
    }
    yield ']}\n';
  })();
}

export type PiCommand = ReturnType<typeof encodePiCommand>;

/** Keep each line contiguous across prompts, aborts, UI replies and probes.
 * Await the write callback before encoding the next part of a large image. */
export async function writeParts(input: Writable, command: PiCommand, active: () => boolean) {
  let start = performance.now();
  for (const chunk of typeof command === 'string' ? [command + '\n'] : command) {
    if (!active()) return;
    await new Promise<void>((resolve, reject) => {
      input.write(chunk, error => error ? reject(error) : resolve());
    });
    if (performance.now() - start >= 4) {
      await yieldToHost();
      start = performance.now();
    }
  }
}
