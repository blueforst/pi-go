import { describe, expect, it, vi } from 'vitest';
import { DeliveryUnknownError, SessionDelivery } from '../lib/delivery';

describe('ambiguous task delivery', () => {
  it('matches re-uploaded content across upload IDs but never another file, Host, chat or text', async () => {
    const delivery = new SessionDelivery();
    const target = { sessionId: 'a' };
    const file = { name: 'a.bin', size: 4, sha256: '1'.repeat(64), target };
    const scope = (id: string) => delivery.attachmentScope('host', target, 'compare', [id]);
    delivery.rememberUpload('host', 'first', file);
    const send = vi.fn(async () => { throw new DeliveryUnknownError('closed'); });
    await expect(delivery.send(scope('first'), send, async () => ({ state: 'pending' }))).rejects.toThrow(DeliveryUnknownError);
    delivery.rememberUpload('host', 'again', file);
    delivery.rememberUpload('host', 'same-name', { ...file, sha256: '2'.repeat(64) });
    delivery.rememberUpload('other', 'again', file);
    expect(delivery.unconfirmed(scope('again'))).toBe(true);
    expect(delivery.unconfirmed(scope('same-name'))).toBe(false);
    expect(delivery.unconfirmed(delivery.attachmentScope('other', target, 'compare', ['again']))).toBe(false);
    expect(delivery.unconfirmed(delivery.attachmentScope('host', { workspaceId: 'a' }, 'compare', ['again']))).toBe(false);
    expect(delivery.unconfirmed(delivery.attachmentScope('host', target, 'changed', ['again']))).toBe(false);
    await expect(delivery.send(scope('again'), send, async () => ({ state: 'accepted', sessionId: 'a' })))
      .resolves.toMatchObject({ retried: true, sessionId: 'a' });
    expect(delivery.unconfirmed(scope('first'))).toBe(false);
    expect(send).toHaveBeenCalledOnce();
  });

  it('queries an accepted operation after a lost ACK without resending the prompt', async () => {
    const delivery = new SessionDelivery();
    const send = vi.fn(async (_id: string) => { throw new DeliveryUnknownError('timeout'); });
    const lookup = vi.fn(async (_id: string) => ({ state: 'accepted' as const, sessionId: 's' }));
    expect(await delivery.send('a', send, lookup)).toMatchObject({ sessionId: 's', recovered: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith(send.mock.calls[0]![0]);
  });

  it('recovers handled commands without waiting for a model run or resending', async () => {
    const delivery = new SessionDelivery();
    const send = vi.fn(async () => { throw new DeliveryUnknownError('offline'); });
    const lookup = async () => ({ state: 'accepted' as const, sessionId: 's', disposition: 'handled' as const });
    await expect(delivery.send('command', send, lookup)).resolves.toMatchObject({
      recovered: true, disposition: 'handled', sessionId: 's'
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it('a manual retry only checks status while delivery is unresolved', async () => {
    const delivery = new SessionDelivery();
    const send = vi.fn(async (_id: string) => { throw new DeliveryUnknownError('offline'); });
    const accepted = async () => ({ state: 'accepted' as const, sessionId: 's' });
    await expect(delivery.send('a', send, async () => { throw Error('offline'); })).rejects.toThrow(DeliveryUnknownError);
    await expect(delivery.send('a', send, async () => ({ state: 'pending' }))).rejects.toThrow(DeliveryUnknownError);
    await delivery.send('a', send, accepted);
    expect(send).toHaveBeenCalledTimes(1);
    await delivery.send('a', send, accepted);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]![0]).not.toBe(send.mock.calls[1]![0]);
  });
});
