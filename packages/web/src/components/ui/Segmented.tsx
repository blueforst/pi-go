import type { ReactNode } from 'react';

interface SegmentedProps<T extends string | number> {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: readonly { value: T; label: ReactNode }[];
  className?: string;
}

export function Segmented<T extends string | number>({ label, value, onChange, options, className }: SegmentedProps<T>) {
  return (
    <div role="group" aria-label={label}
      className={`inline-flex rounded-[10px] bg-[var(--dsh-pill-bg)] p-[3px] gap-0.5 ${className ?? ''}`}>
      {options.map(option => (
        <button type="button" key={option.value} aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
          className={`h-[27px] px-2.5 rounded-lg whitespace-nowrap text-[12px] font-medium transition-colors flex-1
            ${option.value === value ? 'bg-[var(--dsh-glass-strong)] shadow-sm text-[var(--dsh-text)]'
              : 'dsh-text-sec hover:bg-[var(--dsh-glass-bg)]'}`}>
          {option.label}
        </button>
      ))}
    </div>
  );
}
