import { solidMaterialQuery } from '../shared/material';
import { useEffect, useRef, useState } from 'react';
import type { Invoke } from './model';

type Region = { x: number; y: number; width: number; height: number; radius: number };

// DOM and AppKit use logical points. Keep the full rounded rectangle at the
// viewport edges so scrolling doesn't round off a partially visible card.
function measure(node: Element): Region[] {
  const style = getComputedStyle(node);
  if (style.visibility === 'hidden') return [];
  const { x, y, width, height: fullHeight } = node.getBoundingClientRect();
  const height = Math.min(fullHeight, parseFloat(style.getPropertyValue('--fold-height')) || fullHeight);
  if (width < 1 || height < 1 || x >= innerWidth || y >= innerHeight || x + width <= 0 || y + height <= 0) return [];
  const radius = parseFloat(style.getPropertyValue('--fold-radius')) || parseFloat(style.borderTopLeftRadius) || 0;
  return [{ x, y, width, height, radius }];
}

export function useCanvasGlass(invoke: Invoke | undefined, enabled: boolean, compact: boolean) {
  const [ready, setReady] = useState(false);
  const tail = useRef(Promise.resolve());
  useEffect(() => {
    const root = document.querySelector('.fh-canvas-app');
    setReady(false);
    if (!enabled || !invoke || !root) return;
    const reduce = window.matchMedia(solidMaterialQuery);
    let disposed = false, frame = 0, revision = 0, previous = '';
    const observed = new Set<Element>();
    // Coalesce drag frames and serialize teardown with the next presentation.
    function send(regions: Region[]) {
      const key = JSON.stringify(regions);
      if (key === previous) return;
      previous = key;
      const request = ++revision;
      tail.current = tail.current.then(async () => {
        if (request !== revision) return;
        let ok = false;
        try {
          ok = await invoke!<boolean>('plugin_canvas_api', { action: 'glassRegions', payload: regions });
        } catch {
          // A host without the native material must keep opaque surfaces.
          previous = '';
        }
        if (!disposed && request === revision) setReady(ok === true && regions.length > 0);
      });
    }
    function schedule() {
      if (disposed || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const toolbar = root!.querySelector('.canvas-toolbar');
        const surfaces = Array.from(root!.querySelectorAll(compact ? '.canvas-compact-bar' : '.canvas-card'));
        if (toolbar && !toolbar.classList.contains('surface-inactive')) surfaces.unshift(toolbar);
        for (const node of observed) {
          if (!node.isConnected) { resize.unobserve(node); observed.delete(node); }
        }
        for (const node of surfaces) {
          if (!observed.has(node)) { resize.observe(node); observed.add(node); }
        }
        send(reduce.matches ? [] : surfaces.flatMap(measure));
      });
    }
    // AppKit can change its transparency preference without a media event.
    const refreshMaterial = () => { previous = ''; schedule(); };
    window.addEventListener('flowhub:display-options', refreshMaterial);
    const resize = new ResizeObserver(schedule);
    resize.observe(root);
    const changes = new MutationObserver(records => {
      if (records.some(record => record.target instanceof Element &&
        (record.target === root || record.target.matches('.canvas-toolbar, .canvas-card, .canvas-compact-bar, #canvas') ||
         (record.type === 'childList' && !record.target.closest('.canvas-card'))))) schedule();
    });
    changes.observe(root, { subtree: true, childList: true, attributeFilter: ['class', 'style', 'data-folded', 'data-view-only'] });
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    reduce.addEventListener('change', schedule);
    schedule();
    return () => {
      window.removeEventListener('flowhub:display-options', refreshMaterial);
      disposed = true;
      cancelAnimationFrame(frame);
      resize.disconnect();
      changes.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      reduce.removeEventListener('change', schedule);
      send([]);
    };
  }, [enabled, invoke, compact]);
  const studio = !invoke && document.documentElement.hasAttribute('data-widget-studio');
  return enabled && (ready || (studio && !window.matchMedia(solidMaterialQuery).matches));
}
