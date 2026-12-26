import { afterEach, describe, expect, it, vi } from 'vitest';
import { ATTACHMENT_CHUNK_BYTES as chunk, ATTACHMENT_IMAGE_BYTES, sha256Hex } from '@pi-go/protocol';
import { discardUploads, uploadAttachments } from '../lib/attachmentTransfer';
import { newAttachment } from '../store/attachmentDrafts';

type Transfer = Parameters<typeof uploadAttachments>[0];
type Request = Parameters<Transfer['transport']['rpc']>[0];

function scenario(reply: (req: Request) => unknown, file = new File(['abc'], 'test')) {
  const control = new AbortController();
  const rpc = vi.fn(reply);
  const transport = {
    isConnected: true, targetHostId: 'h',
    rpc: async <T,>(req: Request) => await rpc(req) as T
  };
  const options: Transfer = {
    transport, target: { sessionId: 's' }, hostId: 'h', files: [newAttachment(file)],
    signal: control.signal, onProgress: vi.fn()
  };
  return { control, rpc, transport, options, send: () => uploadAttachments(options) };
}

function slowUpload() {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const writes: { ack: (end?: number) => void; fail: () => void }[] = [];
  const size = 8 * chunk + 7;
  const received: number[] = [];
  const transfer = scenario(req => {
    if (req.method === 'attachments.begin') return { uploadId: 'active', offset: 0 };
    if (req.method === 'attachments.write') {
      const start = req.params.offset;
      received.push(start);
      return new Promise((resolve, reject) => {
        writes.push({
          ack(end = Math.min(start + chunk, size)) {
            now += 80;
            resolve({ uploadId: 'active', offset: end });
          },
          fail: () => reject(new Error('lost reply'))
        });
      });
    }
    if (req.method === 'attachments.finish') return { uploadId: 'active', path: '/test', size, name: 'test' };
  }, new File([new Uint8Array(size)], 'test'));
  const progress: number[] = [];
  transfer.options.onProgress = ({ sent }) => progress.push(sent);
  const waitForWrites = (count: number) => vi.waitFor(() => expect(writes).toHaveLength(count), { interval: 5 });
  return { ...transfer, received, writes, size, progress, waitForWrites };
}

describe('chat attachment transfer', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('counts recalled images and inspects only the first bytes of local files before uploading', async () => {
    const file = new File(['GIF89a', 'x'.repeat(64)], 'data');
    const slice = vi.spyOn(file, 'slice');
    const read = vi.spyOn(file, 'arrayBuffer');
    const { rpc, options, send } = scenario(() => { throw new Error('unexpected upload'); }, file);
    const image = {
      name: 'photo', size: ATTACHMENT_IMAGE_BYTES - file.size + 1, path: '/old', uploadId: 'old', imageType: 'image/png'
    } as const;
    options.files = [newAttachment(image), ...options.files];
    await expect(send()).rejects.toThrow('图片合计最多');
    expect(slice).toHaveBeenCalledWith(0, 12);
    expect(read).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('permits exactly 12 MiB of images alongside a file with a misleading name and MIME type', async () => {
    const file = new File(['plain text'], 'document.png', { type: 'image/png' });
    const { options, send } = scenario(req => req.method === 'attachments.begin'
      ? { uploadId: 'txt', offset: file.size }
      : { uploadId: 'txt', size: file.size, name: file.name, path: '/txt' }, file);
    options.files = [newAttachment({
      name: 'image', size: ATTACHMENT_IMAGE_BYTES, imageType: 'image/jpeg', path: '/img', uploadId: 'img'
    }), ...options.files];
    expect((await send()).map(f => f.uploadId)).toEqual(['img', 'txt']);
  });

  it('rechecks cancellation before hashing after reading a header', async () => {
    const file = new File(['x'.repeat(64)], 'next');
    const { rpc, control, options, send } = scenario(() => {}, file);
    options.files = [...options.files, newAttachment({
      name: 'data', size: ATTACHMENT_IMAGE_BYTES, path: '/data', uploadId: 'data'
    })];
    const read = vi.spyOn(file, 'arrayBuffer');
    const result = send();
    control.abort();
    await expect(result).rejects.toThrow('已取消');
    expect(rpc).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('limits writes in flight and reports only contiguous confirmed bytes', async () => {
    const { send, writes, waitForWrites, progress, received, size, rpc } = slowUpload();
    const result = send();
    await waitForWrites(1);
    writes[0]!.ack();
    await waitForWrites(3);
    writes[2]!.ack();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(progress.at(-1)).toBe(chunk);
    expect(writes).toHaveLength(3);
    writes[1]!.ack();
    await waitForWrites(7);
    expect(progress.at(-1)).toBe(3 * chunk);
    for (const write of writes.slice(3).reverse()) write.ack();
    await waitForWrites(9);
    expect(rpc.mock.calls.map(([r]) => r.method)).not.toContain('attachments.finish');
    writes[8]!.ack();
    writes[7]!.ack();
    expect((await result)[0]?.size).toBe(size);
    expect(received).toEqual(Array.from({ length: 9 }, (_, i) => i * chunk));
    expect(progress.filter(Boolean)).toEqual([...received.slice(1), size]);
  });

  it.each(['abort', 'host', 'mismatch', 'lost'] as const)('stops pipelined writes on %s', async cause => {
    const { send, writes, waitForWrites, rpc, control, transport } = slowUpload();
    const result = send();
    await waitForWrites(1);
    writes[0]!.ack();
    await waitForWrites(3);
    if (cause === 'abort') control.abort();
    if (cause === 'host') transport.targetHostId = 'other';
    if (cause === 'mismatch') writes[2]!.ack(1);
    else writes[2]!.fail();
    writes[1]!.ack();
    const expected = { abort: '已取消', host: '连接已断开', mismatch: '位置不匹配', lost: 'lost reply' };
    await expect(result).rejects.toThrow(expected[cause]);
    expect(writes).toHaveLength(3);
    expect(rpc.mock.calls.map(([r]) => r.method)).not.toContain('attachments.finish');
  });

  it('retrieves the remote position on retry and handles empty files without writes', async () => {
    const bytes = new Uint8Array(chunk + 7).fill(41);
    let offset = 0;
    const writes: number[] = [];
    const { rpc, send, options } = scenario(req => {
      if (req.method === 'attachments.begin') {
        if (!req.params.size) return { uploadId: 'empty', offset: 0 };
        expect(req.params.sha256).toBe(sha256Hex(bytes));
        expect(req.params.resumeId).toBe(offset ? 'first' : undefined);
        return { uploadId: 'first', offset };
      }
      if (req.method === 'attachments.write') {
        writes.push(req.params.offset);
        if (offset === 0) {
          offset = chunk;
          throw new Error('lost acknowledgment');
        }
        return { uploadId: 'first', offset: bytes.length };
      }
      if (req.method === 'attachments.finish') {
        return req.params.uploadId === 'first'
          ? { uploadId: 'first', name: 'a.dat', path: '/a.dat', size: bytes.length }
          : { uploadId: 'empty', name: 'b', path: '/b', size: 0 };
      }
      throw new Error(req.method);
    }, new File([bytes], 'a.dat'));
    options.files = [...options.files, newAttachment(new File([], 'b'))];
    await expect(send()).rejects.toThrow('lost acknowledgment');
    expect(rpc).toHaveBeenCalledTimes(2);
    expect((await send()).map(f => f.name)).toEqual(['a.dat', 'b']);
    expect(writes).toEqual([0, chunk]);
    expect(options.onProgress).toHaveBeenLastCalledWith({ name: 'b', sent: bytes.length, total: bytes.length, index: 1 });
  });

  it('stops before sending any bytes to a different Host', async () => {
    const { transport, rpc, send, options } = scenario(() => {
      transport.targetHostId = 'other';
      return { uploadId: 'id', offset: 0 };
    });
    await expect(send()).rejects.toThrow('连接已断开');
    discardUploads(transport, options.hostId, options.files);
    expect(rpc).toHaveBeenCalledOnce();
  });

  it('cancels a late begin receipt and never starts a write', async () => {
    const { control, rpc, send } = scenario(() => {
      control.abort();
      return { uploadId: 'late', offset: 0 };
    });
    await expect(send()).rejects.toThrow('已取消');
    expect(rpc.mock.calls.map(([r]) => r.method)).toEqual(['attachments.begin', 'attachments.cancel']);
  });

  it('does not cancel a resumed upload when navigating away during begin', async () => {
    const { control, rpc, send, options } = scenario(req => {
      if (req.method === 'attachments.begin') {
        if (req.params.resumeId) control.abort();
        return { uploadId: 'active', offset: req.params.resumeId ? 3 : 0 };
      }
      if (req.method === 'attachments.write') throw new Error('lost reply');
      if (req.method === 'attachments.finish') return { uploadId: 'active', path: '/test', size: 3, name: 'test' };
    });
    await expect(send()).rejects.toThrow('lost reply');
    await expect(send()).rejects.toThrow('已取消');
    expect(rpc.mock.calls.map(([r]) => r.method)).not.toContain('attachments.cancel');
    options.signal = new AbortController().signal;
    expect((await send())[0]?.uploadId).toBe('active');
  });

  it('rejects invalid offsets, stale writes, and unrelated final receipts', async () => {
    const badStart = scenario(() => ({ uploadId: 'x', offset: 4 }));
    await expect(badStart.send()).rejects.toThrow('无效的上传进度');
    const badWrite = scenario(() => ({ uploadId: 'x', offset: 0 }));
    await expect(badWrite.send()).rejects.toThrow('位置不匹配');
    expect(badWrite.rpc).toHaveBeenCalledTimes(2);
    const stale = scenario(req => req.method === 'attachments.begin'
      ? { uploadId: 'x', offset: 3 }
      : { uploadId: 'y', name: 'test', path: '/test', size: 3 });
    await expect(stale.send()).rejects.toThrow('接收结果不匹配');
  });

  it('surfaces missing files without touching the network', async () => {
    const missing = new File(['gone'], 'gone.txt');
    vi.spyOn(missing, 'arrayBuffer').mockRejectedValue(new Error('file moved'));
    const { send, rpc } = scenario(() => {}, missing);
    await expect(send()).rejects.toThrow('无法读取「gone.txt」');
    expect(rpc).not.toHaveBeenCalled();
  });
});
