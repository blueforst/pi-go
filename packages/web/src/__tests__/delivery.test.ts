import { describe, expect, it, vi } from 'vitest';
import { DeliveryUnknownError, SessionDelivery } from '../lib/delivery';

describe('ambiguous task delivery', () => {
  it('queries an accepted operation after a lost ACK without resending the prompt', async () => {
    const delivery = new SessionDelivery();
    const send = vi.fn(async (_id: string) => { throw new DeliveryUnknownError('timeout'); });
    const lookup = vi.fn(async (_id: string) => ({ state: 'accepted' as const, sessionId: 's' }));
    expect(await delivery.send('a', send, lookup)).toMatchObject({ sessionId: 's', recovered: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith(send.mock.calls[0]![0]);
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
