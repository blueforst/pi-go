import { MagnifyingGlass } from '@phosphor-icons/react';

export function ListFilter({ label, value, onChange, maxLength, disabled }: {
  label: string; value: string; onChange: (value: string) => void; maxLength?: number; disabled?: boolean;
}) {
  return (
    <label className="flex items-center gap-1.5 px-3 h-[34px] rounded-full" style={{ background: 'var(--dsh-pill-bg)' }}>
      <MagnifyingGlass size={13} className="dsh-text-ter shrink-0" />
      <input type="search" disabled={disabled} value={value} onChange={e => onChange(e.target.value)}
        placeholder={label + '…'} aria-label={label} maxLength={maxLength}
        className="min-w-0 w-full bg-transparent text-xs focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]" />
    </label>
  );
}
