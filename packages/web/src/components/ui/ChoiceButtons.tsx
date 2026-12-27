import './choice-buttons.css';

type Choice<T extends string> = { id: T; label: string; hint?: string };

/** A compact, labelled group of mutually exclusive immediate actions. */
export function ChoiceButtons<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: readonly Choice<T>[];
  onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="choice-buttons">
      {options.map(option => (
        <button key={option.id} type="button" aria-pressed={value === option.id}
          title={option.hint} onClick={() => { if (option.id !== value) onChange(option.id); }}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function RunningMessageChoice({ value, onToggle }: { value: 'queue' | 'steer'; onToggle: () => void }) {
  return (
    <ChoiceButtons label="运行中发消息" value={value} onChange={onToggle} options={[
      { id: 'queue', label: '排队', hint: '等当前回答完成后发送' },
      { id: 'steer', label: '插话', hint: '在当前任务中尽快发送' }
    ]} />
  );
}
