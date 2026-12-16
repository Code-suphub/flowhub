import { isComposingKey } from './shortcuts';
import { useEffect, useRef, type ComponentProps, type InputHTMLAttributes, type ReactNode } from 'react';
import { XIcon } from 'lucide-react';
import { Tooltip } from './controls';
import { Button as ShadcnButton } from '../components/ui/button';
import { Input as ShadcnInput } from '../components/ui/input';
import { Tabs as ShadcnTabs, TabsList, TabsTrigger } from '../components/ui/tabs';
import { Dialog as ShadcnDialog, DialogClose, DialogContent, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { cn } from '../lib/utils';

type ButtonProps = { 'data-fh-cancel'?: boolean } & ComponentProps<'button'> & Pick<ComponentProps<typeof ShadcnButton>, 'variant' | 'size'>;
export function Button({ className = '', variant, size = 'lg', type = 'button', ...props }: ButtonProps) {
  const classes = className.split(/\s+/);
  const legacyVariant = classes.includes('primary') ? 'default' : classes.includes('danger') ? 'destructive' : 'outline';
  return <ShadcnButton autoFocus={props['data-fh-cancel']} type={type} variant={variant ?? legacyVariant} size={size}
    className={cn('fh-button', classes.filter(name => name !== 'primary' && name !== 'danger').join(' '))} {...props} />;
}
export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <ShadcnInput {...props} />;
}
export type Tab = { id: string; label: string; help?: string };
export function Tabs({ items, value, onChange, label }: { items: readonly Tab[]; value: string; onChange: (id: string) => void; label: string }) {
  return <ShadcnTabs value={value} onValueChange={next => onChange(String(next))} className="min-w-0 flex-1">
    <TabsList activateOnFocus data-fh-tabs="" className="fh-tabs justify-start" aria-label={label}>
      {items.map(item => <Tooltip key={item.id} content={item.help}><TabsTrigger className="flex-none" value={item.id} id={`tab-${item.id}`} aria-controls={`panel-${item.id}`}>{item.label}</TabsTrigger></Tooltip>)}
    </TabsList>
  </ShadcnTabs>;
}
export function Dialog({ title, onClose, busy, children, notice, className, modal = true, initialFocus, restoreFocus=true, fixedHeight=false, footer }: {
  title: ReactNode; onClose: () => void; busy: boolean; children: ReactNode; notice?: string; className?: string; modal?: boolean;
  initialFocus?: ComponentProps<typeof DialogContent>['initialFocus']; restoreFocus?: boolean; fixedHeight?: boolean; footer?: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(document.activeElement as HTMLElement | null);
  useEffect(() => () => {
    if(!restoreFocus)return;
    const previous = previousFocus.current, closingFocus = document.activeElement;
    if (previous?.isConnected) requestAnimationFrame(() => {
      const active = document.activeElement;
      if (previous.isConnected && (active === document.body || active === closingFocus || active?.hasAttribute('data-base-ui-focus-guard'))) previous.focus();
    });
  }, [restoreFocus]);
  const message = notice ? <p role="alert" className="fh-dialog-notice whitespace-pre-wrap">{notice}</p> : null;
  return <ShadcnDialog open modal={modal} onOpenChange={(open, details) => {
    if (details.reason === 'escape-key' && isComposingKey(details.event)) { details.cancel(); return; }
    if (!open && !busy) onClose();
  }} disablePointerDismissal>
    <DialogContent ref={panel} className={cn('fh-dialog gap-0', fixedHeight && 'fh-dialog-fixed', className)} showCloseButton={false} showBackdrop={modal} aria-busy={busy} initialFocus={initialFocus ?? (() => panel.current?.querySelector<HTMLElement>('[data-fh-cancel]:not(:disabled)') ?? true)} finalFocus={false}>
      <DialogHeader className="mb-4 flex-row items-center justify-between gap-4">
        <DialogTitle>{title}</DialogTitle>
        <DialogClose render={<Button variant="ghost" size="icon-sm" className="fh-dialog-close fh-panel-close" disabled={busy} aria-label="关闭" />}>
          <XIcon aria-hidden="true" />
        </DialogClose>
      </DialogHeader>
      {fixedHeight ? <>
        <div className="fh-dialog-body" role="region" aria-label="正文" tabIndex={0}>{children}</div>
        {footer || message ? <div className="fh-dialog-footer">{message}{footer}</div> : null}
      </> : <>{children}{footer}{message}</>}
    </DialogContent>
  </ShadcnDialog>;
}
