import { useState } from 'react';
import { Select } from '../shared/controls';
import {
  glassAppearanceOptions,
  resolveWidgetAppearanceFallback,
  validGlassAppearance,
  type ResolvedWidgetAppearance,
  type WidgetGlassAppearance,
} from './glass';
import type { Invoke } from './model';

/** 桌面小组件独立玻璃外观选择器（画布菜单与设置页共用）。 */
export function GlassAppearance({
  value,
  invoke,
  disabled,
  onError,
  showLabel,
}: {
  showLabel?: boolean;
  value: WidgetGlassAppearance;
  invoke?: Invoke;
  disabled: boolean;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);

  async function select(next: string) {
    if (!invoke || disabled || !validGlassAppearance(next) || next === value) return;
    setBusy(true);
    onError('');
    try {
      const result = await invoke<{ mode?: WidgetGlassAppearance; resolved?: ResolvedWidgetAppearance }>(
        'plugin_canvas_api',
        { action: 'setGlassAppearance', payload: { value: next } },
      );
      const mode = result?.mode && validGlassAppearance(result.mode) ? result.mode : next;
      const resolved = result?.resolved && ['follow', 'dark', 'light-silver'].includes(result.resolved)
        ? result.resolved
        : resolveWidgetAppearanceFallback(mode);
      window.dispatchEvent(new window.CustomEvent('flowhub:canvas-appearance', { detail: { mode, resolved } }));
    } catch (reason) {
      onError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  return <div className="fh-glass-appearance flex items-center justify-between gap-2">
    {showLabel ? <span className="text-sm">小组件外观</span> : null}
    <Select
      label="小组件玻璃外观"
      value={value}
      disabled={disabled || busy}
      onChange={next => void select(next)}
      options={glassAppearanceOptions}
    />
  </div>;
}
