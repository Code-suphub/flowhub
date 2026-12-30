import { useState } from 'react';
import {
  defaultGlassStyle,
  glassStyleOptions,
  validGlassStyle,
  type WidgetGlassStyle,
} from './glass';
import type { Invoke } from './model';

/** 桌面小组件原生液态玻璃风格切换（标准 Regular / 通透 Clear）。 */
export function GlassStyle({
  value,
  invoke,
  disabled,
  onError,
  showLabel,
}: {
  showLabel?: boolean;
  value: WidgetGlassStyle;
  invoke?: Invoke;
  disabled: boolean;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const current = validGlassStyle(value) ? value : defaultGlassStyle;

  async function select(next: WidgetGlassStyle) {
    if (!invoke || disabled || busy || next === current) return;
    setBusy(true);
    onError('');
    try {
      const result = await invoke<WidgetGlassStyle>('plugin_canvas_api', {
        action: 'setGlassStyle',
        payload: { value: next },
      });
      const mode = validGlassStyle(result) ? result : next;
      window.dispatchEvent(new window.CustomEvent('flowhub:canvas-style', { detail: mode }));
    } catch (reason) {
      onError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  return <div className="fh-glass-style flex items-center justify-between gap-2">
    {showLabel ? <span className="text-sm">玻璃风格</span> : null}
    <div
      role="radiogroup"
      aria-label="玻璃风格"
      className="grid grid-cols-2 gap-0.5 rounded-[11px] bg-[color-mix(in_srgb,var(--fh-text)_8%,transparent)] p-[3px]"
    >
      {glassStyleOptions.map(option => {
        const checked = option.value === current;
        return <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={checked}
          disabled={disabled || busy}
          onClick={() => void select(option.value)}
          className={`min-h-7 min-w-14 cursor-pointer whitespace-nowrap rounded-lg px-3 text-sm text-[var(--fh-text)] transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--fh-accent)] disabled:cursor-not-allowed disabled:opacity-50 ${checked ? 'bg-[var(--fh-surface)] font-semibold shadow-sm' : 'hover:bg-[var(--fh-glass-chip)]'}`}
        >
          {option.label}
        </button>;
      })}
    </div>
  </div>;
}
