/** The containing button owns the label and aria-pressed state. */
export function ToggleSwitch({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden="true"
      className="dsh-toggle-track w-[42px] h-[25px] rounded-full p-[2.5px] inline-flex items-center shrink-0"
      style={{ background: on ? 'var(--dsh-accent)' : 'var(--dsh-pill-bg)' }}
    >
      <span
        className="dsh-toggle-knob w-5 h-5 rounded-full bg-white shadow-sm"
        style={{ transform: `translateX(${on ? '17px' : '0px'})` }}
      />
    </span>
  );
}
