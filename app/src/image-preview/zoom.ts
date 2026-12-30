export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 5;

export function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(value * 1000) / 1000));
}

/**
 * 根据连续滚轮/捏合 deltaY 计算下一缩放倍率。
 * 触控板双指捏合通常触发小幅连续 deltaY，用指数曲线比固定倍率更接近 macOS 原生手感。
 */
export function zoomFromWheelDelta(current: number, deltaY: number, isPinch: boolean): number {
  const sensitivity = isPinch ? 0.01 : 0.004;
  const clampedDelta = Math.max(-180, Math.min(180, deltaY));
  return clampZoom(current * Math.exp(-clampedDelta * sensitivity));
}

/** 根据 macOS 原生 `NSEvent.magnification` 增量计算下一缩放倍率。 */
export function zoomFromMagnification(current: number, magnification: number): number {
  if (!Number.isFinite(magnification)) return clampZoom(current);
  const clampedDelta = Math.max(-0.5, Math.min(0.5, magnification));
  return clampZoom(current * (1 + clampedDelta));
}

/** 判断放大状态下的 wheel 事件应作为双指平移还是缩放处理。 */
export function shouldPanOnWheel(
  zoom: number,
  ctrlKey: boolean,
  metaKey: boolean,
  deltaX: number,
  deltaY: number,
): boolean {
  if (ctrlKey || metaKey || zoom <= 1.01) return false;
  // 有水平分量或细腻触控板滑动时优先平移，避免放大后双指滑动误变狂缩放。
  return Math.abs(deltaX) > 0 || Math.abs(deltaY) < 48;
}

/** 限制平移范围，避免把图片完全拖出可视舞台。 */
export function clampPanOffset(
  offset: { x: number; y: number },
  zoom: number,
  stageWidth: number,
  stageHeight: number,
): { x: number; y: number } {
  if (zoom <= 1.01) return { x: 0, y: 0 };
  const maxX = Math.max(120, (stageWidth * (zoom - 1)) / 2 + stageWidth * 0.25);
  const maxY = Math.max(120, (stageHeight * (zoom - 1)) / 2 + stageHeight * 0.25);
  return {
    x: Math.max(-maxX, Math.min(maxX, offset.x)),
    y: Math.max(-maxY, Math.min(maxY, offset.y)),
  };
}
