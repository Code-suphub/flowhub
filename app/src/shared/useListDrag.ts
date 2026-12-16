import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { isComposingKey } from './shortcuts';
import { useCatalogDragMotion } from './useCatalogDragMotion';

// Flat settings lists use the same insertion points and cancellation semantics.
// Only the owner knows how to persist the new visible order.
export function useListDrag(displayOrder: readonly string[], moveOrder: (id:string, index:number) => void,
  { disabled=false, scope='' } = {}) {
  const identity = JSON.stringify(displayOrder);
  const [draggingSource, setDraggingSource] = useState('');
  const [dropTarget, setDropTarget] = useState<{ id: string; position: 'before' | 'after' } | null>(null);
  const dropTargetRef = useRef<{ id: string; position: 'before' | 'after' } | null>(null);
  const stopPointerDrag = useRef<(() => void) | null>(null);
  const draggedHandle = useRef(false);
  const dragMotion = useCatalogDragMotion({ rowSelector: '[data-source]', identityAttribute: 'data-source', previewClassName: 'fh-root settings-search-drag-preview', draggingClassName: 'settings-search-dragging' });
  const updateDropTarget = (next: { id: string; position: 'before' | 'after' } | null) => {
    const current = dropTargetRef.current;
    if (current?.id === next?.id && current?.position === next?.position) return;
    dropTargetRef.current = next; setDropTarget(next);
  };
  function beginDrag(source: string, event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || disabled) return;
    draggedHandle.current = false;
    const list = event.currentTarget.closest<HTMLElement>('[data-order-list]');
    const sourceRow = event.currentTarget.closest<HTMLElement>('[data-source]');
    if (!list || !sourceRow) return;
    stopPointerDrag.current?.();
    const { pointerId, clientX, clientY } = event;
    let moved = false;
    const rowAt = (x: number, y: number) => {
      const row = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-source]');
      return row && list.contains(row) && row.dataset.source !== source && displayOrder.includes(row.dataset.source!) ? row : null;
    };
    const dropAt = (row: HTMLElement, y: number) => {
      const rect = row.getBoundingClientRect(), position = (y - rect.top) < rect.height / 2 ? 'before' : 'after';
      const id = row.dataset.source!;
      updateDropTarget({ id, position });
      return { id, position } as const;
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onCancel);
      window.removeEventListener('keydown', onKey, true);
      dragMotion.end();
      if (stopPointerDrag.current === cleanup) stopPointerDrag.current = null;
    };
    const onMove = (move: PointerEvent) => {
      if (move.pointerId !== pointerId) return;
      if (!moved && Math.hypot(move.clientX - clientX, move.clientY - clientY) < 5) return;
      if (!moved) dragMotion.lift(sourceRow, list, [source], clientX, clientY);
      moved = true;
      draggedHandle.current = true;
      dragMotion.move(move.clientX, move.clientY);
      move.preventDefault();
      const row = rowAt(move.clientX, move.clientY);
      if (row) dropAt(row, move.clientY);
      else updateDropTarget(null);
    };
    const onUp = (up: PointerEvent) => {
      if (up.pointerId !== pointerId) return;
      if (moved) {
        const row = rowAt(up.clientX, up.clientY);
        if (row) {
          const { id, position } = dropAt(row, up.clientY), targetIndex = displayOrder.indexOf(id);
          let index = targetIndex + (position === 'after' ? 1 : 0);
          if (displayOrder.indexOf(source) < index) index--;
          dragMotion.captureDrop();
          moveOrder(source, index);
        }
      }
      cleanup(); setDraggingSource(''); updateDropTarget(null);
    };
    const onCancel = () => { cleanup(); setDraggingSource(''); updateDropTarget(null); };
    const onKey = (key: KeyboardEvent) => { if (key.key === 'Escape' && !isComposingKey(key)) { key.preventDefault(); key.stopPropagation(); onCancel(); } };
    setDraggingSource(source);
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onCancel);
    window.addEventListener('keydown', onKey, true);
    stopPointerDrag.current = cleanup;
  }
  useEffect(() => () => stopPointerDrag.current?.(), []);
  useEffect(() => { stopPointerDrag.current?.(); setDraggingSource(''); updateDropTarget(null); }, [scope, disabled, identity]);
  return { beginDrag, draggedHandle, draggingSource, dropTarget };
}
