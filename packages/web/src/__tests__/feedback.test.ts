import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyPlainText } from '../lib/clipboard';
import { useAppStore } from '../store/useAppStore';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('copy and notification feedback', () => {
  it('propagates a denied native copy without attempting another write', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    const execCommand = vi.fn();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    vi.stubGlobal('document', { execCommand });
    await expect(copyPlainText('content')).rejects.toThrow('denied');
    expect(execCommand).not.toHaveBeenCalled();
    expect(writeText).toHaveBeenCalledOnce();
  });

  it('does not let a previous timer hide a repeated notification', () => {
    vi.useFakeTimers();
    const { showToast } = useAppStore.getState();
    showToast('same');
    vi.advanceTimersByTime(2200);
    showToast('same');
    vi.advanceTimersByTime(500);
    expect(useAppStore.getState().toastText).toBe('same');
    vi.advanceTimersByTime(2100);
    expect(useAppStore.getState().toastText).toBeNull();
  });
});
