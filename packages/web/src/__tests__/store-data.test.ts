import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasSavedPluginPref, loadEnabledPlugins, loadSavedHosts, savePairedHost } from '../store/preferences';
import { parseSessionEntries } from '../store/sessionEntries';

const host = { hostId: 'a', hostName: 'A', hostSignPub: 'public-a', relayUrl: 'https://test.invalid' };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('persisted browser state', () => {
  it('skips damaged and duplicate entries on startup and preserves unrelated records on save', () => {
    const local = { ...host, hostId: 'local', relayUrl: 'ws://127.0.0.1:9090/ws/direct' };
    const unknown = { futureField: 2 };
    const list = [null, unknown, { ...host, hostName: {}, extra: 1 }, host, local];
    let raw = JSON.stringify(list);
    vi.stubGlobal('localStorage', { getItem: () => raw, setItem: (_: string, updated: string) => { raw = updated; } });
    expect(loadSavedHosts()).toEqual([{ ...host, hostName: 'a' }, local]);
    expect(savePairedHost({ ...host, hostSignPub: 'new' }, true)).toBe(false);
    expect(savePairedHost(host)).toBe(true);
    expect(JSON.parse(raw)).toEqual([{ ...host, extra: 1 }, null, unknown, local]);
  });

  it('never overwrites the paired host list after a read or parse error', () => {
    const write = vi.fn();
    const read = vi.fn().mockReturnValueOnce('{').mockReturnValueOnce('{}').mockImplementation(() => {
      throw new Error('Storage unavailable');
    });
    vi.stubGlobal('localStorage', { getItem: read, setItem: write });
    for (let i = 0; i < 3; i++) expect(savePairedHost(host)).toBe(false);
    expect(loadSavedHosts()).toEqual([]);
    expect(write).not.toHaveBeenCalled();
  });

  it('reads only boolean plugin preferences', () => {
    vi.stubGlobal('localStorage', { getItem: () => '{"magicContext":"false","files":false,"extra":true}' });
    expect(loadEnabledPlugins()).toMatchObject({ magicContext: false, files: false, extra: true });
    expect(hasSavedPluginPref('magicContext')).toBe(false);
    expect(hasSavedPluginPref('files')).toBe(true);
  });
});

it('keeps turn keys unique when a real entry already uses the next fallback suffix', () => {
  const user = (id: string) => ({ id, type: 'message', message: { role: 'user', content: id } });
  const { turns } = parseSessionEntries([user('a'), null, user('a-1'), user('a'), undefined, user('a-2')]);
  expect(turns.map(t => t.userText)).toEqual(['a', 'a-1', 'a', 'a-2']);
  expect(new Set(turns.map(t => t.id)).size).toBe(4);
});

it('keeps the same legacy turns mounted when another device shifts the history window', () => {
  const entry = { type: 'message', message: { role: 'user', content: 'again' } };
  const page = (start: number) => parseSessionEntries([entry, entry, { ...entry, id: 'offset-4' }], {
    idPrefix: 'p' + start,
    turnRanges: [start, start + 4, start + 8].map(i => ({ start: i, end: i + 4 }))
  }).turns.map(t => t.id);
  const before = page(0);
  const after = page(4);
  expect(before[1]).toBe(after[0]);
  expect(before[0]).not.toBe(after[0]);
  expect(after[2]).toBe('t-offset-4');
  expect(new Set(after).size).toBe(3);
});
