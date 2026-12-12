import { useRef, useState, type CSSProperties } from 'react';
import { RotateCcw } from 'lucide-react';
import { Button } from '../shared/ui';
import { defaultTransparency, maxTransparency, validTransparency } from './glass';
import type { Invoke } from './model';

// Both the canvas and Settings use this control. A drag can outlive the
// popover, so flush the last value even if the user dismisses it immediately.
export function GlassTransparency({ value, invoke, disabled, onError, showLabel }: {
  showLabel?: boolean;
  value: number; invoke?: Invoke; disabled: boolean; onError: (message: string) => void;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const next = useRef<number | null>(null), adjusting = useRef(false);
  const level = draft ?? value;
  async function adjust(candidate: number) {
    if (!invoke || disabled || !validTransparency(candidate)) return;
    setDraft(candidate);
    onError('');
    next.current = candidate;
    if (adjusting.current) return;
    adjusting.current = true;
    try {
      while (next.current !== null) {
        const current = next.current;
        next.current = null;
        try {
          await invoke('plugin_canvas_api', { action: 'setGlassTransparency', payload: { value: current } });
          window.dispatchEvent(new window.CustomEvent('flowhub:canvas-transparency', { detail: current }));
        } catch (reason) {
          if (next.current === null) onError(reason instanceof Error ? reason.message : String(reason));
        }
        if (next.current === null) setDraft(null);
        await new Promise(resolve => setTimeout(resolve, 65));
      }
    } finally { adjusting.current = false; }
  }
  return <div className="fh-transparency" data-stacked={showLabel}>
    {showLabel && <span>背景透明度</span>}
    <input type="range" aria-label="背景透明度" aria-valuetext={level + '%'}
      min={0} max={maxTransparency} step={1} value={level} disabled={disabled}
      style={{ '--fh-fill': level / maxTransparency * 100 + '%' } as CSSProperties}
      onChange={event => void adjust(event.currentTarget.valueAsNumber)} />
    <span className="fh-transparency-value tabular-nums">{level}%</span>
    <Button size="sm" variant="ghost" aria-label="恢复默认透明度" disabled={disabled || level === defaultTransparency}
      onClick={() => void adjust(defaultTransparency)}><RotateCcw aria-hidden="true" />恢复默认</Button>
  </div>;
}
