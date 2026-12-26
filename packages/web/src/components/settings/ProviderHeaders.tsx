import { X } from '@phosphor-icons/react';
import { type ProviderHeaderEntry } from '@pi-go/protocol';

export function maskHeaderVal(key: string, val: string): string {
  if (!val) return '';
  if (val.startsWith('$') || val.startsWith('!')) return val;
  if (/auth|key|token|secret|cookie/i.test(key)) {
    return val.length > 10 ? `${val.slice(0, 4)}…${val.slice(-3)}` : '••••••';
  }
  return val;
}

export function HeadersEditor({
  rows,
  onChange
}: {
  rows: ProviderHeaderEntry[];
  onChange: (next: ProviderHeaderEntry[]) => void;
}) {
  return (
    <div className="space-y-1.5 pt-0.5">
      <div className="flex items-center justify-between text-[11px]">
        <span className="dsh-text-sec font-medium">自定义请求头（Headers · 支持 $ENV_VAR）</span>
        <button
          type="button"
          onClick={() => onChange([...rows, { key: '', value: '' }])}
          className="font-medium pressable"
          style={{ color: 'var(--dsh-accent)' }}
        >
          ＋ 添加请求头
        </button>
      </div>
      {rows.map((h, idx) => (
        <div key={idx} className="flex items-center gap-1.5">
          <input
            type="text"
            value={h.key}
            onChange={(e) => {
              const next = [...rows];
              next[idx] = { ...h, key: e.target.value };
              onChange(next);
            }}
            placeholder="Header 名称（如 HTTP-Referer）"
            className="w-[42%] rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
            style={{ background: 'var(--dsh-pill-bg)' }}
          />
          <input
            type="text"
            value={h.value}
            onChange={(e) => {
              const next = [...rows];
              next[idx] = { ...h, value: e.target.value };
              onChange(next);
            }}
            placeholder="值（支持 $ENV_VAR）"
            className="flex-1 min-w-0 rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
            style={{ background: 'var(--dsh-pill-bg)' }}
          />
          <button
            type="button"
            onClick={() => onChange(rows.filter((_, i) => i !== idx))}
            className="w-7 h-7 rounded-full flex items-center justify-center text-xs shrink-0 hover:bg-[var(--dsh-pill-bg)] dsh-text-ter"
          >
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}
