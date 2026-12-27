/** Use the native API when present. A LAN HTTP page can lack it entirely. */
export async function copyPlainText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  if (!document.execCommand) throw new Error('Clipboard is unavailable');
  const previous = document.activeElement;
  const selection = window.getSelection();
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange()) : [];
  const field = document.createElement('textarea');
  field.readOnly = true;
  field.tabIndex = -1;
  field.value = text;
  field.style.cssText = 'position:fixed;top:0;left:-10000px;opacity:0;pointer-events:none';
  document.body.appendChild(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    if (!document.execCommand('copy')) throw new Error('Copy was rejected');
  } finally {
    field.remove();
    if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    if (selection && ranges.length) {
      selection.removeAllRanges();
      for (const range of ranges) selection.addRange(range);
    }
  }
}

export function copySessionId(id: string, notify: (message: string) => void) {
  return copyPlainText(id).then(
    () => notify('已复制会话 ID'),
    () => notify('复制失败，请允许客户端访问剪贴板')
  );
}
