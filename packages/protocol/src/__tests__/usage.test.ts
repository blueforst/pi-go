import { describe, expect, it } from 'vitest';
import { readPiUsage } from '../usage.js';

describe('Pi usage normalization', () => {
  const raw = { input: 12, output: 3, cacheRead: 5, cacheWrite: 6 };
  it('uses the recorded total once, including explicit zero cost', () => {
    expect(readPiUsage({ ...raw, totalTokens: 27, cost: { total: 0.01, input: 0.03 } }))
      .toEqual({ ...raw, totalTokens: 27, cost: 0.01 });
    expect(readPiUsage({ ...raw, cost: 0 })?.cost).toBe(0);
    expect(readPiUsage({ ...raw, cost: { total: 0 } })?.cost).toBe(0);
  });
  it('includes cache reads and writes when totals are absent', () => {
    const result = readPiUsage({ ...raw, totalTokens: 0, cost: { input: 0.01, output: 0.03, cacheRead: 0.05, cacheWrite: 0.04 } });
    expect(result?.totalTokens).toBe(26);
    expect(result?.cost).toBeCloseTo(0.13);
    expect(readPiUsage({ cacheRead: 10, cost: { cacheRead: 0.005 } })?.totalTokens).toBe(10);
  });
  it('marks invalid or incomplete pricing as unpriced, without dropping valid tokens', () => {
    for (const cost of [undefined, -1, NaN, Infinity, null, '', { input: 2 }, { total: -1 }, { input: 'unknown' }]) {
      expect(readPiUsage({ ...raw, cost })).toEqual({ ...raw, totalTokens: 26 });
    }
    expect(readPiUsage({ input: '100', output: -10, totalTokens: NaN, cacheRead: 2.5 })).toMatchObject({ totalTokens: 100 });
    expect(readPiUsage({})).toBeUndefined();
    expect(readPiUsage({ input: 0, output: 0, cost: 0 })).toBeUndefined();
  });
});
