import { useId, useState, type ReactNode, type KeyboardEvent } from 'react';
import { Button, Input } from '../shared/ui';
import { Help, Switch, Select } from '../shared/controls';
import { canonical } from './model';
import { isComposingKey, shortcutKeys } from '../shared/shortcuts';
export function Row({ label, help, note, noteId, children }: { label: string; help?: string; note?: ReactNode; noteId?: string; children: ReactNode }) {
  const hasNote = note != null && note !== '' && typeof note !== 'boolean';
  return <div className="settings-row grid gap-2 sm:grid-cols-2 items-center" data-setting-label={label} tabIndex={-1}>
    <div className={hasNote ? 'flex flex-wrap items-center gap-x-2 gap-y-1' : 'flex items-center gap-2'}>
      <span>{label}</span>{help ? <Help label={`${label}说明`}>{help}</Help> : null}
      {hasNote ? <small id={noteId} className="fh-copy-note w-full">{note}</small> : null}
    </div>
    <div className="min-w-0" data-setting-control>{children}</div>
  </div>;
}
export function TextField({ label, value, onChange, help, type = 'text', min, max, readOnly = false }: { label: string; value: unknown; onChange?: (value: string) => void; help?: string; type?: string; min?: number; max?: number; readOnly?: boolean }) { return <Row label={label} help={help}><Input aria-label={label} value={String(value ?? '')} type={type} min={min} max={max} readOnly={readOnly} onChange={e => onChange?.(e.target.value)} /></Row>; }
export function Toggle({ label, checked, onChange, disabled, help, note }: { label: string; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean; help?: string; note?: string }) {
  const id = useId();
  const noteId = note ? id : undefined;
  return <Row label={label} help={help} note={note} noteId={noteId}>
    <Switch label={label} checked={checked} onChange={onChange} disabled={disabled} aria-describedby={noteId} />
  </Row>;
}
export function Choice({ label, value, options, onChange, help, disabled }: { label: string; value: string; options: { value: string; label: string }[]; onChange: (value: string) => void; help?: string; disabled?: boolean }) { return <Row label={label} help={help}><Select label={label} value={value} options={options} onChange={onChange} disabled={disabled} /></Row>; }
export function Shortcut({ label, value, taken, onChange, allowBare = false, inline = false, disabled = false }: { label: string; value: string; taken: string[]; onChange: (value: string) => void; allowBare?: boolean; inline?: boolean; disabled?: boolean }) {
  const [capturing, setCapturing] = useState(false), [error, setError] = useState('');
  function key(event: KeyboardEvent) {
    if (disabled || !capturing || isComposingKey(event.nativeEvent)) return;
    event.preventDefault(); event.stopPropagation();
    const modified = event.ctrlKey || event.altKey || event.shiftKey || event.metaKey;
    if (event.key === 'Escape' && !modified) { setCapturing(false); setError(''); return; }
    if (['Backspace', 'Delete'].includes(event.key) && allowBare && !modified) { onChange(''); setCapturing(false); return; }
    const result = shortcutKeys.capture(event.nativeEvent, allowBare);
    if (!result) return;
    if (result.error || !result.value) { setError(result.error || '请使用组合键'); return; }
    const next = result.value;
    if (taken.some(v => v && canonical(v) === canonical(next))) { setError('快捷键与其他入口冲突'); return; }
    onChange(next); setError(''); setCapturing(false);
  }
  const control = <><Button aria-label={label} aria-pressed={capturing} disabled={disabled} onClick={() => setCapturing(true)} onBlur={() => setCapturing(false)} onKeyDown={key}>{capturing ? '请按快捷键…' : shortcutKeys.format(value) || '未设置'}</Button>{error ? <p role="alert">{error}</p> : null}</>;
  return inline ? <span className="settings-shortcut-inline">{control}</span> : <Row label={label}><div className="settings-shortcut-control"><small className="fh-muted">{capturing ? '按 Esc 取消' : allowBare ? '点击录入，按 Delete 清空' : '点击录入快捷键'}</small>{control}</div></Row>;
}
