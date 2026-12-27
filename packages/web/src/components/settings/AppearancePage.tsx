import { useAppFields } from '../../store/useAppFields';
import { Check } from '@phosphor-icons/react';
import { DSH_PRESETS, getActiveAccent, useThemeMode } from '../../lib/theme';

export function AppearancePage() {
  const {
    themePref, accentSource, preset, customHue, setThemePref, setPreset, setCustomHue
  } = useAppFields(
    'themePref', 'accentSource', 'preset', 'customHue', 'setThemePref', 'setPreset',
    'setCustomHue'
  );
  const mode = useThemeMode(themePref);
  const activeAccent = getActiveAccent(mode, accentSource, preset, customHue);

  return (
    <>
      <div>
        <div className="px-3 pb-1 text-[13px] font-medium dsh-text-sec">明暗</div>
        <div className="dsh-glass-card rounded-[14px] p-3 grid grid-cols-3 gap-2">
          {([
            { id: 'light', label: '浅色', bg: '#F2F4FA', card: '#FFFFFF', bar: '#4B67B4' },
            { id: 'dark', label: '深色', bg: '#141720', card: '#1F2433', bar: '#97B1F0' },
            { id: 'system', label: '跟随系统', bg: 'linear-gradient(135deg,#F2F4FA 50%,#141720 50%)', card: '#FFFFFF', bar: '#4B67B4' }
          ] as const).map((m) => {
            const active = themePref === m.id;
            return (
              <button key={m.id} type="button" aria-pressed={active} onClick={() => setThemePref(m.id)} className="flex flex-col items-center gap-2 pressable">
                <div className="w-full aspect-[4/3] rounded-xl p-2 flex flex-col justify-between overflow-hidden transition-colors" style={{ background: `${m.bg} border-box`, border: `2px solid ${active ? 'var(--dsh-accent)' : 'var(--dsh-hairline)'}` }}>
                  <div className="w-8 h-1.5 rounded-full" style={{ background: m.bar, opacity: 0.75 }} />
                  <div className="space-y-1">
                    <div className="w-3/4 h-2 rounded-full ml-auto" style={{ background: m.bar, opacity: 0.28 }} />
                    <div className="w-full h-2.5 rounded-full" style={{ background: m.card, opacity: 0.85 }} />
                  </div>
                </div>
                <span className="text-xs font-medium transition-colors" style={{ color: active ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)' }}>{m.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div>
        <div className="px-3 pb-1 text-[13px] font-medium dsh-text-sec">配色</div>
        <div className="dsh-glass-card rounded-[14px] p-3 space-y-3">
          <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
            {DSH_PRESETS.map((p) => {
              const active = accentSource === 'preset' && preset === p.id;
              const dot = mode === 'light' ? p.light : p.dark;
              return (
                <button key={p.id} type="button" aria-pressed={active} onClick={() => setPreset(p.id)} className="flex flex-col items-center gap-2 pressable py-1">
                  <span
                    className="dsh-swatch w-8 h-8 rounded-full flex items-center justify-center"
                    style={{
                      background: dot,
                      boxShadow: active ? `0 0 0 3px var(--dsh-bg-top), 0 0 0 5px ${dot}` : 'inset 0 0 0 1px rgba(0,0,0,0.08)'
                    }}
                  >
                    {active && <Check size={15} weight="bold" color="#fff" className="dsh-check-pop" />}
                  </span>
                  <span className={`text-xs ${active ? 'font-semibold' : 'dsh-text-sec'}`}>{p.name}</span>
                </button>
              );
            })}
          </div>
          <div className="pt-4 dsh-hair-t space-y-1.5">
            <div className="flex justify-between text-xs">
              <span className="font-medium">自定义色相</span>
              <span className="font-mono dsh-text-sec">{accentSource === 'custom' ? `${customHue}°` : '拖动启用'}</span>
            </div>
            <input
              type="range"
              aria-label="自定义色相"
              min={0}
              max={360}
              value={customHue}
              onChange={(e) => setCustomHue(Number(e.target.value))}
              className="dsh-hue-slider"
            />
          </div>
          <div className="pt-3 dsh-hair-t flex items-center justify-between text-xs">
            <span className="dsh-text-sec">当前主色</span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-full" style={{ background: activeAccent, boxShadow: 'inset 0 0 0 1px rgba(0,0,0,0.08)' }} />
              <span className="font-mono text-[11.5px] dsh-text-sec uppercase">{activeAccent}</span>
            </span>
          </div>
        </div>
      </div>
    </>
  );
}
