import { isComposingKey } from './shortcuts';
import type { KeyboardEvent } from 'react';

export const orderShortcuts = 'ArrowUp ArrowDown Home End Alt+ArrowUp Alt+ArrowDown';

/** Only handles own reordering keys. A tree row still uses arrows for navigation. */
export function orderKey(event: KeyboardEvent<HTMLElement>, index: number, count: number, move: (to: number) => void) {
  if (event.defaultPrevented || isComposingKey(event.nativeEvent) || event.ctrlKey || event.metaKey || event.shiftKey || index < 0) return;
  const key = event.key;
  if (event.altKey && key !== 'ArrowUp' && key !== 'ArrowDown') return;
  const to = key === 'Home' ? 0 : key === 'End' ? count - 1 :
    key === 'ArrowUp' ? index - 1 : key === 'ArrowDown' ? index + 1 : null;
  if (to === null) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.repeat || to < 0 || to >= count || to === index) return;
  moveWithFocus(event.currentTarget, () => move(to));
}

export function moveWithFocus(handle: HTMLElement, move: () => void) {
  const focused = document.activeElement === handle;
  move();
  if (!focused) return;
  requestAnimationFrame(() => {
    if (!handle.isConnected) return;
    if (document.activeElement === document.body) handle.focus({preventScroll:true});
    if (document.activeElement === handle) handle.scrollIntoView?.({block:'nearest'});
  });
}
