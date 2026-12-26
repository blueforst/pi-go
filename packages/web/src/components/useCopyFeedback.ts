import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useAppFields } from '../store/useAppFields';

/** Show a checkmark only after the browser accepts the clipboard write. */
export function useCopyFeedback() {
  const { showToast } = useAppFields('showToast');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const generation = useRef(0);
  const timer = useRef<number | undefined>(undefined);

  useLayoutEffect(() => () => {
    ++generation.current;
    window.clearTimeout(timer.current);
  }, []);

  const copyText = useCallback(async (key: string, text: string) => {
    const id = ++generation.current;
    window.clearTimeout(timer.current);
    setCopiedKey(null);
    try {
      await navigator.clipboard.writeText(text);
      if (id !== generation.current) return;
      setCopiedKey(key);
      timer.current = window.setTimeout(() => setCopiedKey(null), 1400);
    } catch {
      if (id === generation.current) showToast('无法访问剪贴板，请手动复制或检查浏览器权限');
    }
  }, [showToast]);

  return { copyText, copiedKey };
}
