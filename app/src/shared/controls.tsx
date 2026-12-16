import { isComposingKey } from './shortcuts';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { observePopupOwner } from '../../../../common-components/packages/frontend/dom/popup';
import { cn } from '../lib/utils';
import { Popover } from '@base-ui/react/popover';
import { Info } from 'lucide-react';
import { Switch as ShadcnSwitch } from '../components/ui/switch';
import { Select as ShadcnSelect, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '../components/ui/select';
import { Tooltip as ShadcnTooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../components/ui/tooltip';

export function Switch({checked, onChange, disabled, label, id, tabIndex, 'aria-describedby': describedBy}: {checked: boolean; onChange: (value: boolean) => void; disabled?: boolean; label: string; id?: string; tabIndex?: number; 'aria-describedby'?: string}) {
  return <ShadcnSwitch id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} {...(tabIndex===undefined?{}:{tabIndex})} aria-label={label} aria-describedby={describedBy} />;
}

export function Tooltip({children, content}: {children: ReactElement; content?: ReactNode}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  if (!content) return children;
  return <TooltipProvider>
    <ShadcnTooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger render={children} aria-describedby={open ? id : undefined} />
      <TooltipContent id={id} role="tooltip" side="bottom">{content}</TooltipContent>
    </ShadcnTooltip>
  </TooltipProvider>;
}
/** 悬停或聚焦预览，首次点击固定，再次点击或 Esc 关闭。 */
export function Help({label = '说明', side = 'bottom', align = 'start', children}: {
  label?: string; side?: 'top' | 'bottom'; align?: 'start' | 'center' | 'end'; children: ReactNode;
}) {
  const [mode, setMode] = useState<'closed' | 'preview' | 'pinned'>('closed');
  const timer = useRef<number | undefined>(undefined);
  const id = useId();
  useEffect(() => () => clearTimeout(timer.current), []);
  function preview() {
    clearTimeout(timer.current);
    setMode(current => current === 'closed' ? 'preview' : current);
  }
  function leave() {
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMode(current => current === 'preview' ? 'closed' : current), 160);
  }
  return <span className="fh-help"><Popover.Root open={mode !== 'closed'} onOpenChange={(next, details) => {
    if (details.reason === 'escape-key' && isComposingKey(details.event)) { details.cancel(); return; }
    if (details.reason === 'trigger-press' && mode === 'preview') {
      details.cancel();
      setMode('pinned');
    } else setMode(next ? 'pinned' : 'closed');
  }}>
    <Popover.Trigger aria-label={label} aria-describedby={mode === 'closed' ? undefined : id}
      onPointerEnter={event => { if (event.pointerType !== 'touch') preview(); }}
      onPointerLeave={event => { if (!event.currentTarget.matches(':focus-visible')) leave(); }}
      onFocus={preview}
      onBlur={leave}>
      <Info size={15} strokeWidth={1.6} aria-hidden="true" />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner className="fh-help-positioner" side={side} align={align} sideOffset={5} collisionPadding={12}>
        <Popover.Popup className="fh-help-popup" aria-label={label} initialFocus={false} finalFocus={false}
          onPointerEnter={preview} onPointerLeave={leave}>
          <span id={id}>{children}</span>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root></span>;
}

export interface SelectOption {value: string; label: string; disabled?: boolean; group?: string}
export function Select({value, options, onChange, label, disabled, id, labelledBy, popupClassName,finalFocus,valueLabel}: {value: string; options: readonly SelectOption[]; onChange: (value: string) => void; label: string; disabled?: boolean; id?: string; labelledBy?: string; popupClassName?: string;finalFocus?:ComponentProps<typeof SelectContent>['finalFocus'];valueLabel?:ReactNode}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const actions = useRef<{ unmount(): void } | null>(null);
  const changeOpen = (next: boolean) => setOpen(next);
  // Remove the visible layer before paint; Base UI may retain hidden options
  // for keyboard navigation, so don't conditionally remove SelectContent.
  useLayoutEffect(() => { if (!open) actions.current?.unmount(); }, [open]);
  useEffect(() => {
    if (!open) return;
    if (disabled) { changeOpen(false); return; }
    return trigger.current ? observePopupOwner(trigger.current, () => changeOpen(false)) : undefined;
  }, [open, disabled]);
  const groups=new Map<string | undefined,SelectOption[]>();
  for(const option of options){
    const group=groups.get(option.group);
    if(group)group.push(option);else groups.set(option.group,[option]);
  }
  return <ShadcnSelect actionsRef={actions} open={open} onOpenChange={changeOpen} items={options.map(({value, label}) => ({value, label}))} value={value} onValueChange={next => { if (typeof next === 'string') onChange(next); }} disabled={disabled}>
    <SelectTrigger ref={trigger} id={id} aria-label={label} aria-labelledby={labelledBy}><SelectValue>{() => valueLabel ?? (options.find(option => option.value === value)?.label || '请选择')}</SelectValue></SelectTrigger>
    <SelectContent className={cn('fh-select-popup', popupClassName)} side="bottom" align="start" alignItemWithTrigger={false} aria-label={label} finalFocus={finalFocus}>
      {[...groups].map(([group,items])=><SelectGroup key={group ?? ''}>
        {group?<SelectLabel>{group}</SelectLabel>:null}
        {items.map(option => <SelectItem key={option.value} value={option.value} disabled={option.disabled} title={option.label}>{option.label}</SelectItem>)}
      </SelectGroup>)}
    </SelectContent>
  </ShadcnSelect>;
}

export function EmptyState({children, error}: {children: ReactNode; error?: boolean}) {return <p className="fh-empty" role={error ? 'alert' : 'status'}>{children}</p>;}
