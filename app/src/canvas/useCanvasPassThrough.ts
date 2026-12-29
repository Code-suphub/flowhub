import { useCallback, useEffect, useRef } from 'react';
import type { Invoke } from './model';

export type HitRect = { x: number; y: number; width: number; height: number };
type InteractivePayload = { blocked: boolean; rects: HitRect[] };

const OVERLAY_SELECTOR = '[role="dialog"], [role="menu"], [role="listbox"], .fh-select-popup, [data-slot="dialog-content"]';

function hasVisibleOverlay(): boolean {
  const nodes = document.querySelectorAll(OVERLAY_SELECTOR);
  for (const node of nodes) {
    if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true' || node.hasAttribute('data-ending-style')) {
      continue;
    }
    const style = getComputedStyle(node);
    if (style.display !== 'none' && style.visibility !== 'hidden') {
      return true;
    }
  }
  return false;
}

// 与 useCanvasGlass 保持一致：折叠卡片只上报可见高度，避免透明裁切区域拦截下层点击。
function measureRect(node: Element, allowHidden: boolean): HitRect | null {
  const style = getComputedStyle(node);
  if (style.display === 'none' || (!allowHidden && style.visibility === 'hidden')) return null;
  const { x, y, width, height: fullHeight } = node.getBoundingClientRect();
  const height = Math.min(fullHeight, parseFloat(style.getPropertyValue('--fold-height')) || fullHeight);
  if (!Number.isFinite(x) || !Number.isFinite(y) || width < 1 || height < 1) return null;
  if (x >= innerWidth || y >= innerHeight || x + width <= 0 || y + height <= 0) return null;
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

/**
 * 向宿主上报桌面组件当前的可交互区域，供 macOS 在透明空白处动态启用点击穿透。
 * 拖拽、缩放、打开菜单/弹窗/下拉框等期间会立即进入 `blocked` 状态，保证交互不丢失。
 */
export function useCanvasPassThrough(
  invoke: Invoke | undefined,
  blocked: boolean,
  compact: boolean,
) {
  const tail = useRef(Promise.resolve());
  const previous = useRef('');
  const gestureActive = useRef(false);
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  const compactRef = useRef(compact);
  compactRef.current = compact;
  const scheduleRef = useRef<() => void>(() => {});

  const send = useCallback((payload: InteractivePayload) => {
    if (!invoke) return;
    const key = JSON.stringify(payload);
    if (key === previous.current) return;
    previous.current = key;
    tail.current = tail.current.then(async () => {
      try {
        await invoke('plugin_canvas_api', { action: 'interactiveRegions', payload });
      } catch {
        // 宿主窗口销毁或暂不支持时清掉缓存，下次变更可重试。
        previous.current = '';
      }
    });
  }, [invoke]);

  const setGestureActive = useCallback((active: boolean) => {
    if (gestureActive.current === active) return;
    gestureActive.current = active;
    if (active) {
      send({ blocked: true, rects: [] });
    } else {
      scheduleRef.current();
    }
  }, [send]);

  useEffect(() => {
    const root = document.querySelector('.fh-canvas-app');
    if (!invoke || !root) return;
    let disposed = false;
    let frame = 0;
    const observed = new Set<Element>();

    function collect(): InteractivePayload {
      if (blockedRef.current || gestureActive.current) {
        return { blocked: true, rects: [] };
      }
      if (hasVisibleOverlay()) {
        return { blocked: true, rects: [] };
      }
      const rects: HitRect[] = [];
      if (compactRef.current) {
        root!.querySelectorAll('.canvas-compact-bar, .compact-notice').forEach(node => {
          const rect = measureRect(node, false);
          if (rect) rects.push(rect);
        });
        return { blocked: false, rects };
      }
      // 工具栏在鼠标离开窗口后会加上 surface-inactive（visibility: hidden），
      // 这里仍保留它的布局矩形，便于鼠标移到顶部时能唤醒工具栏。
      const toolbar = root!.querySelector('.canvas-toolbar');
      if (toolbar) {
        const rect = measureRect(toolbar, true);
        if (rect) rects.push(rect);
      }
      root!.querySelectorAll('.canvas-card, .canvas-blank, .canvas-view-only-compact, .canvas-refresh-error, .canvas-detail-loading, .canvas-detail-failure, .canvas-preview-return').forEach(node => {
        const rect = measureRect(node, false);
        if (rect) rects.push(rect);
      });
      const notice = root!.querySelector('#notice');
      if (notice && notice.textContent?.trim()) {
        const rect = measureRect(notice, false);
        if (rect) rects.push(rect);
      }
      return { blocked: false, rects };
    }

    function flush() {
      if (disposed) return;
      const targets = Array.from(root!.querySelectorAll(
        compactRef.current
          ? '.canvas-compact-bar, .compact-notice'
          : '.canvas-toolbar, .canvas-card, .canvas-blank, .canvas-view-only-compact, .canvas-refresh-error, .canvas-detail-loading, .canvas-detail-failure, .canvas-preview-return, #notice'
      ));
      for (const node of observed) {
        if (!node.isConnected) { resize?.unobserve(node); observed.delete(node); }
      }
      for (const node of targets) {
        if (!observed.has(node)) { resize?.observe(node); observed.add(node); }
      }
      send(collect());
    }

    function schedule() {
      if (disposed || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        flush();
      });
    }

    scheduleRef.current = schedule;
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule);
    resize?.observe(root);
    const rootChanges = new MutationObserver(records => {
      if (records.some(record => record.target instanceof Element &&
        (record.target === root || record.target.matches('.canvas-toolbar, .canvas-card, .canvas-compact-bar, #canvas') ||
          (record.type === 'childList' && !record.target.closest('.canvas-card'))))) {
        schedule();
      }
    });
    rootChanges.observe(root, {
      subtree: true,
      childList: true,
      attributeFilter: ['class', 'style', 'data-folded', 'data-view-only'],
    });
    // 仅观察 body 的直接子节点变化以捕获 Portal 渲染的 Select/Popover/Dialog 弹层。
    const portalChanges = new MutationObserver(schedule);
    portalChanges.observe(document.body, { childList: true });
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    schedule();
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      resize?.disconnect();
      rootChanges.disconnect();
      portalChanges.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      scheduleRef.current = () => {};
    };
  }, [invoke, send]);

  useEffect(() => {
    if (blocked) send({ blocked: true, rects: [] });
    else scheduleRef.current();
  }, [blocked, compact, send]);

  return { setGestureActive };
}
