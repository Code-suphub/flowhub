// Match the previous default's native opacity (70%) on the linear scale.
export const defaultTransparency = 30;
export const maxTransparency = 90;
export function validTransparency(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= maxTransparency;
}

/** 桌面小组件独立玻璃外观模式。 */
export type WidgetGlassAppearance = 'follow' | 'dark' | 'light-silver' | 'auto-wallpaper';
/** 解析后的实际外观（`auto-wallpaper` 会解析为 `dark` 或 `light-silver`）。 */
export type ResolvedWidgetAppearance = 'follow' | 'dark' | 'light-silver';

export const defaultGlassAppearance: WidgetGlassAppearance = 'follow';
export const glassAppearanceOptions: { value: WidgetGlassAppearance; label: string }[] = [
  { value: 'follow', label: '跟随应用主题' },
  { value: 'dark', label: '暗调玻璃' },
  { value: 'light-silver', label: '冷银微透' },
  { value: 'auto-wallpaper', label: '自适应壁纸' },
];

export function validGlassAppearance(value: unknown): value is WidgetGlassAppearance {
  return typeof value === 'string' && glassAppearanceOptions.some(item => item.value === value);
}

export function resolveWidgetAppearanceFallback(mode: WidgetGlassAppearance): ResolvedWidgetAppearance {
  if (mode === 'dark' || mode === 'light-silver') return mode;
  return 'follow';
}

/** 桌面小组件原生玻璃风格：标准（Regular，稳定模糊易读）/ 通透（Clear，高透折射）。 */
export type WidgetGlassStyle = 'regular' | 'clear';
export const defaultGlassStyle: WidgetGlassStyle = 'regular';
export const glassStyleOptions: { value: WidgetGlassStyle; label: string }[] = [
  { value: 'regular', label: '标准' },
  { value: 'clear', label: '通透' },
];

export function validGlassStyle(value: unknown): value is WidgetGlassStyle {
  return value === 'regular' || value === 'clear';
}
