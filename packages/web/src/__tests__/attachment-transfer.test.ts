import { describe, expect, it, vi } from 'vitest';
import { ATTACHMENT_CHUNK_BYTES as chunk, sha256Hex } from '@pi-go/protocol';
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

describe('chat attachment transfer', () => {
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
