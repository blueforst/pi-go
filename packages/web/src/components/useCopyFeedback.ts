import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { copyPlainText } from '../lib/clipboard';
import { useAppStore } from '../store/useAppStore';

/** Show a checkmark only after the browser accepts the clipboard write. */
export function useCopyFeedback() {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const generation = useRef(0);
  const timer = useRef<number | undefined>(undefined);

  useLayoutEffect(() => () => {
    ++generation.current;
    window.clearTimeout(timer.current);
  }, []);

  const copyText = useCallback(async (key: string, text: string, notice?: string) => {
    const id = ++generation.current;
    window.clearTimeout(timer.current);
    setCopiedKey(null);
    try {
      await copyPlainText(text);
      if (id !== generation.current) return;
      setCopiedKey(key);
      if (notice) useAppStore.getState().showToast(notice);
      timer.current = window.setTimeout(() => setCopiedKey(null), 1400);
    } catch {
      if (id === generation.current) useAppStore.getState().showToast('无法访问剪贴板，请手动复制或检查浏览器权限');
    }
  }, []);

  return { copyText, copiedKey };
}
