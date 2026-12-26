import { useState } from 'react';
import { extractPiPackageName, isValidPiPackageSpec } from '@pi-go/protocol';

export function usePiPackage(reportedName?: string, target?: string | null) {
  const [edit, setEdit] = useState<{ text: string; target?: string | null }>();
  // Follow the package inspected by the Host or desktop until the user
  // edits the input. Never carry an explicit pin over to a different Host.
  const latest = extractPiPackageName(reportedName) + '@latest';
  const text = edit && edit.target === target ? edit.text : undefined;
  const spec = text?.trim() || latest;
  return {
    value: text ?? latest, latest, spec, explicit: text?.trim() || undefined,
    valid: isValidPiPackageSpec(spec),
    change: (text: string) => setEdit({ text, target })
  };
}

export function PiPackageField({ choice, disabled }: { choice: ReturnType<typeof usePiPackage>; disabled: boolean }) {
  return (
    <div className="flex-1 min-w-0">
      <input type="text" aria-label="Pi 内核包与版本" value={choice.value} disabled={disabled}
        onChange={e => choice.change(e.target.value)} placeholder={choice.latest} aria-invalid={!choice.valid}
        className="w-full rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
        style={{ background: 'var(--dsh-pill-bg)' }} />
      {!choice.valid && <p role="alert" className="mt-1 text-[11px] text-[var(--dsh-err)] break-words">
        仅支持 @earendil-works 或 @mariozechner 的 pi-coding-agent，可追加 @版本号 或 @标签。
      </p>}
    </div>
  );
}
