import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { ChevronLeft, ChevronRight, ClipboardPaste, Maximize2, Minimize2, Minus, Plus, X } from 'lucide-react';
import { nativeHost } from '../shared/native';
import { formatTimestamp } from '../shared/time';
import { clampPanOffset, clampZoom, MAX_ZOOM, MIN_ZOOM, shouldPanOnWheel, zoomFromMagnification, zoomFromWheelDelta } from './zoom';
import './image-preview.css';

export type PreviewImageItem = {
  id: number;
  title: string;
  kind: string;
  fileType?: string | null;
  sourceName?: string | null;
  lastSeenAt?: string | null;
};

type PreviewSnapshot = {
  items: PreviewImageItem[];
  index: number;
  revision: number;
};

type SafariGestureEvent = Event & { scale: number };

/** 独立大屏剪贴板图片预览窗口，支持触控板捏合缩放、双指平移、1:1 切换、左右翻图与一键粘贴。 */
export function ImagePreview() {
  const invoke = nativeHost()?.core?.invoke;
  const [snapshot, setSnapshot] = useState<PreviewSnapshot>({ items: [], index: 0, revision: 0 });
  const [index, setIndex] = useState(0);
  const [assets, setAssets] = useState<Record<number, string>>({});
  const [loadingId, setLoadingId] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [fitMode, setFitMode] = useState<'fit' | 'actual'>('fit');
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [pasting, setPasting] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const assetsRef = useRef<Record<number, string>>({});
  assetsRef.current = assets;
  const inflightRef = useRef<Set<number>>(new Set());
  const zoomRef = useRef(1);
  zoomRef.current = zoom;
  const hasImageRef = useRef(false);
  const gesturingRef = useRef(false);
  const gestureStartZoomRef = useRef(1);
  const nativeMagnifyAtRef = useRef(0);
  const dragRef = useRef<{ pointerId: number; x: number; y: number; ox: number; oy: number; moved: boolean } | null>(null);

  const item = snapshot.items[index];
  const imageUrl = item ? assets[item.id] : undefined;
  hasImageRef.current = Boolean(imageUrl);

  const resetView = useCallback(() => {
    setFitMode('fit');
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  const applySnapshot = useCallback((next: PreviewSnapshot) => {
    if (!next || !Array.isArray(next.items)) return;
    setSnapshot(next);
    setIndex(Math.max(0, Math.min(next.index || 0, Math.max(0, next.items.length - 1))));
    setError('');
    setNaturalSize(null);
    resetView();
  }, [resetView]);

  const closePreview = useCallback(async () => {
    if (!invoke) {
      window.close();
      return;
    }
    try {
      await invoke('close_clipboard_image_preview');
    } catch {
      window.close();
    }
  }, [invoke]);

  const loadItemAsset = useCallback(async (target: PreviewImageItem | undefined, showLoading: boolean) => {
    if (!invoke || !target) return;
    if (assetsRef.current[target.id] || inflightRef.current.has(target.id)) return;
    inflightRef.current.add(target.id);
    if (showLoading) setLoadingId(target.id);
    try {
      const result = await invoke<Record<string, { imageUrl?: string }>>('load_clipboard_assets', {
        ids: [target.id],
        includeFilePreview: target.kind === 'file',
      });
      const url = result?.[String(target.id)]?.imageUrl;
      if (typeof url === 'string' && url) {
        assetsRef.current = { ...assetsRef.current, [target.id]: url };
        setAssets(prev => (prev[target.id] ? prev : { ...prev, [target.id]: url }));
      } else if (showLoading) {
        setError('图片原图暂不可用，请确认文件未被移动。');
      }
    } catch (reason) {
      if (showLoading) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      inflightRef.current.delete(target.id);
      if (showLoading) setLoadingId(current => (current === target.id ? null : current));
    }
  }, [invoke]);

  // 初始化快照并监听复用窗口时的更新事件。
  useEffect(() => {
    if (!invoke) return;
    let alive = true;
    void invoke<PreviewSnapshot>('get_clipboard_image_preview')
      .then(data => { if (alive) applySnapshot(data); })
      .catch(reason => { if (alive) setError(reason instanceof Error ? reason.message : String(reason)); });

    let unlisten: (() => void) | undefined;
    const listen = nativeHost()?.event?.listen;
    if (listen) {
      void listen('flowhub:image-preview-updated', event => {
        if (alive) applySnapshot(event.payload as PreviewSnapshot);
      }).then(fn => {
        if (alive) unlisten = fn;
        else fn();
      }).catch(() => {});
    }
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [invoke, applySnapshot]);

  // 仅在当前项变更时加载当前原图；相邻图片延迟静默预加载，避免首帧并发抢占主线程。
  useEffect(() => {
    if (!item) return;
    setError('');
    setNaturalSize(null);
    void loadItemAsset(item, true);
    const timer = window.setTimeout(() => {
      void loadItemAsset(snapshot.items[index - 1], false);
      void loadItemAsset(snapshot.items[index + 1], false);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [item?.id, index, snapshot.items, loadItemAsset]);

  const step = useCallback((delta: -1 | 1) => {
    setIndex(current => {
      const next = current + delta;
      if (next < 0 || next >= snapshot.items.length) return current;
      resetView();
      return next;
    });
  }, [snapshot.items.length, resetView]);

  const toggleActualSize = useCallback(() => {
    if (!naturalSize || !stageRef.current) {
      resetView();
      return;
    }
    if (fitMode === 'actual') {
      resetView();
      return;
    }
    const stage = stageRef.current.getBoundingClientRect();
    const availW = Math.max(1, stage.width - 40);
    const availH = Math.max(1, stage.height - 40);
    const fittedScale = Math.min(1, availW / naturalSize.width, availH / naturalSize.height);
    const targetZoom = clampZoom(1 / Math.max(0.05, fittedScale));
    setFitMode('actual');
    setZoom(targetZoom);
    setOffset({ x: 0, y: 0 });
  }, [fitMode, naturalSize, resetView]);

  const pasteCurrent = useCallback(async () => {
    if (!invoke || !item || pasting) return;
    setPasting(true);
    setError('');
    try {
      await invoke('close_clipboard_image_preview');
      await invoke('activate_clipboard', { id: item.id });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPasting(false);
    }
  }, [invoke, item, pasting]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' || (event.metaKey && event.key.toLowerCase() === 'w')) {
        event.preventDefault();
        void closePreview();
        return;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        step(-1);
        return;
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        step(1);
        return;
      }
      if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        void pasteCurrent();
        return;
      }
      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        setZoom(z => clampZoom(z * 1.25));
        return;
      }
      if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        setZoom(z => clampZoom(z / 1.25));
        return;
      }
      if (event.key === '0') {
        event.preventDefault();
        resetView();
        return;
      }
      if (event.key === '1') {
        event.preventDefault();
        toggleActualSize();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closePreview, step, pasteCurrent, resetView, toggleActualSize]);

  const toggleActualSizeRef = useRef(toggleActualSize);
  toggleActualSizeRef.current = toggleActualSize;

  // 监听 macOS 原生触控板双指捏合（NSEvent.magnification）与智能缩放（双指轻点 / Magic Mouse 双击）。
  useEffect(() => {
    const onNativeMagnify = (event: Event) => {
      if (!hasImageRef.current) return;
      const magnification = (event as CustomEvent<{ magnification?: number }>).detail?.magnification;
      if (typeof magnification !== 'number' || !Number.isFinite(magnification)) return;
      nativeMagnifyAtRef.current = Date.now();
      setZoom(prev => {
        const next = zoomFromMagnification(prev, magnification);
        setFitMode('fit');
        if (next <= 1.01) setOffset({ x: 0, y: 0 });
        return next;
      });
    };
    const onNativeSmartMagnify = () => {
      if (!hasImageRef.current) return;
      toggleActualSizeRef.current();
    };
    window.addEventListener('flowhub:native-magnify', onNativeMagnify);
    window.addEventListener('flowhub:native-smart-magnify', onNativeSmartMagnify);
    return () => {
      window.removeEventListener('flowhub:native-magnify', onNativeMagnify);
      window.removeEventListener('flowhub:native-smart-magnify', onNativeSmartMagnify);
    };
  }, []);

  // 监听 WKWebView/Safari 原生触控板双指捏合手势（浏览器预览或兜底）。
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onGestureStart = (event: Event) => {
      if (!imageUrl) return;
      event.preventDefault();
      gesturingRef.current = true;
      gestureStartZoomRef.current = zoomRef.current;
    };
    const onGestureChange = (event: Event) => {
      if (!imageUrl) return;
      event.preventDefault();
      const scale = (event as SafariGestureEvent).scale;
      if (!Number.isFinite(scale) || scale <= 0) return;
      const next = clampZoom(gestureStartZoomRef.current * scale);
      setZoom(next);
      setFitMode('fit');
      if (next <= 1.01) setOffset({ x: 0, y: 0 });
    };
    const onGestureEnd = (event: Event) => {
      if (!imageUrl) return;
      event.preventDefault();
      gesturingRef.current = false;
    };
    stage.addEventListener('gesturestart', onGestureStart, { passive: false });
    stage.addEventListener('gesturechange', onGestureChange, { passive: false });
    stage.addEventListener('gestureend', onGestureEnd, { passive: false });
    return () => {
      stage.removeEventListener('gesturestart', onGestureStart);
      stage.removeEventListener('gesturechange', onGestureChange);
      stage.removeEventListener('gestureend', onGestureEnd);
    };
  }, [imageUrl]);

  function onWheel(event: React.WheelEvent<HTMLDivElement>) {
    if (!imageUrl) return;
    // gesturestart~gestureend 或原生 NSEvent.magnify 期间跳过 wheel 缩放，避免双重缩放。
    if (gesturingRef.current || Date.now() - nativeMagnifyAtRef.current < 120) {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    if (shouldPanOnWheel(zoom, event.ctrlKey, event.metaKey, event.deltaX, event.deltaY)) {
      const rect = stageRef.current?.getBoundingClientRect();
      setOffset(prev => clampPanOffset(
        { x: prev.x - event.deltaX, y: prev.y - event.deltaY },
        zoom,
        rect?.width || 1200,
        rect?.height || 800,
      ));
      return;
    }
    const isPinch = event.ctrlKey || event.metaKey;
    setZoom(prev => {
      const next = zoomFromWheelDelta(prev, event.deltaY, isPinch);
      setFitMode('fit');
      if (next <= 1.01) setOffset({ x: 0, y: 0 });
      return next;
    });
  }

  function onPointerDown(event: ReactPointerEvent<HTMLImageElement>) {
    if (event.button !== 0 || zoom <= 1.01) return;
    dragRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      ox: offset.x,
      oy: offset.y,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLImageElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    const rect = stageRef.current?.getBoundingClientRect();
    setOffset(clampPanOffset(
      { x: drag.ox + dx, y: drag.oy + dy },
      zoom,
      rect?.width || 1200,
      rect?.height || 800,
    ));
  }

  function onPointerUp(event: ReactPointerEvent<HTMLImageElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  const parsedDate = item?.lastSeenAt ? new Date(item.lastSeenAt) : null;
  const dateLabel = parsedDate && Number.isFinite(parsedDate.getTime()) ? formatTimestamp(parsedDate) : '';
  const hasMultiple = snapshot.items.length > 1;
  const displayTitle = item?.title || '剪贴板图片';

  return (
    <div className="fh-image-preview-shell" role="dialog" aria-label="图片大屏预览">
      <header className="fh-image-preview-header">
        <div className="fh-image-preview-meta">
          <h1 title={displayTitle}>{displayTitle}</h1>
          {hasMultiple ? <span>{index + 1} / {snapshot.items.length}</span> : null}
          {naturalSize ? <span>{naturalSize.width} × {naturalSize.height}</span> : null}
          {item?.sourceName ? <span>{item.sourceName}</span> : null}
          {dateLabel ? <span>{dateLabel}</span> : null}
        </div>
        <div className="fh-image-preview-controls">
          <button type="button" className="fh-image-preview-btn" aria-label="缩小" disabled={!imageUrl || zoom <= MIN_ZOOM} onClick={() => setZoom(z => clampZoom(z / 1.25))}>
            <Minus aria-hidden="true" />
          </button>
          <span className="fh-image-preview-zoom-label">{Math.round(zoom * 100)}%</span>
          <button type="button" className="fh-image-preview-btn" aria-label="放大" disabled={!imageUrl || zoom >= MAX_ZOOM} onClick={() => setZoom(z => clampZoom(z * 1.25))}>
            <Plus aria-hidden="true" />
          </button>
          <button type="button" className="fh-image-preview-btn" aria-label={fitMode === 'actual' ? '适应窗口' : '查看原始尺寸'} disabled={!imageUrl || !naturalSize} onClick={toggleActualSize}>
            {fitMode === 'actual' ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
            {fitMode === 'actual' ? '适应' : '1:1'}
          </button>
          <button type="button" className="fh-image-preview-btn primary" disabled={!item || pasting} onClick={() => void pasteCurrent()}>
            <ClipboardPaste aria-hidden="true" />
            粘贴
          </button>
          <button type="button" className="fh-image-preview-btn" aria-label="关闭预览" onClick={() => void closePreview()}>
            <X aria-hidden="true" />
          </button>
        </div>
      </header>

      <main
        ref={stageRef}
        className="fh-image-preview-stage"
        onWheel={onWheel}
        onClick={event => {
          if (event.target === event.currentTarget) void closePreview();
        }}
      >
        {hasMultiple ? (
          <button type="button" className="fh-image-preview-nav prev" aria-label="上一张图片" disabled={index <= 0} onClick={() => step(-1)}>
            <ChevronLeft aria-hidden="true" />
          </button>
        ) : null}

        {imageUrl ? (
          <img
            ref={imgRef}
            src={imageUrl}
            alt={displayTitle}
            decoding="async"
            draggable={false}
            style={{
              transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
              cursor: zoom > 1.01 ? 'grab' : 'zoom-in',
            }}
            onLoad={event => {
              const target = event.currentTarget;
              setNaturalSize({ width: target.naturalWidth, height: target.naturalHeight });
            }}
            onDoubleClick={toggleActualSize}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          />
        ) : (
          <div className="fh-image-preview-status">
            <span>{loadingId === item?.id ? '正在载入原图…' : error || '没有可预览的图片'}</span>
          </div>
        )}

        {hasMultiple ? (
          <button type="button" className="fh-image-preview-nav next" aria-label="下一张图片" disabled={index >= snapshot.items.length - 1} onClick={() => step(1)}>
            <ChevronRight aria-hidden="true" />
          </button>
        ) : null}
      </main>

      <footer className="fh-image-preview-footer">
        <span>
          <kbd>Esc</kbd> 关闭 · <kbd>双击</kbd> / <kbd>1</kbd> 1:1 · <kbd>双指捏合</kbd> / <kbd>滚轮</kbd> 缩放 · <kbd>双指滑动</kbd> 平移
          {hasMultiple ? <> · <kbd>←</kbd> <kbd>→</kbd> 切图</> : null}
          {' · '}
          <kbd>↵</kbd> 粘贴原图
        </span>
        {error && imageUrl ? <span className="fh-image-preview-error" role="alert">{error}</span> : null}
      </footer>
    </div>
  );
}
