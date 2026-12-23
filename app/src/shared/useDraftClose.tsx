import { useState } from 'react';
import { Button, Dialog } from './ui';

/** Preserve the editing surface while a potentially destructive transition is pending. */
export function useDraftClose(dirty: boolean | (() => boolean), busy: boolean) {
  const [pending, setPending] = useState<(() => void) | null>(null);
  const cancel = () => setPending(null);
  function request(leave: () => void) {
    if (busy || pending) return;
    const isDirty = typeof dirty === 'function' ? dirty() : dirty;
    if (isDirty) setPending(() => leave);
    else leave();
  }
  const confirmation = pending && <Dialog title="放弃这次修改？" busy={busy} onClose={cancel}>
    <p>尚未保存的修改将丢失。</p>
    <div className="flex justify-end gap-2 pt-4">
      <Button data-fh-cancel onClick={cancel}>继续编辑</Button>
      <Button variant="destructive" onClick={() => { cancel(); pending(); }}>放弃修改</Button>
    </div>
  </Dialog>;
  return { request, confirmation };
}
