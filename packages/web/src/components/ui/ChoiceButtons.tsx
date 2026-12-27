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
