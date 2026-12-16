/** FlowHub displays local time with a 24-hour clock. Keep each view's precision. */
const minutes = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const;
const clock = { ...minutes, second: '2-digit' } as const;
const day = { month: '2-digit', day: '2-digit' } as const;
const date = { year: 'numeric', ...day } as const;
const styles = {
  clock, minutes, date, sample: { ...day, ...minutes },
  short: { ...date, ...minutes }, full: { ...date, ...clock },
} as const;
const cache = new Map<keyof typeof styles, Intl.DateTimeFormat>();

export function formatTimestamp(value: number | Date, style: keyof typeof styles = 'full') {
  const at = typeof value === 'number' ? value : value.getTime();
  if (!Number.isFinite(at) || Math.abs(at) > 8.64e15) return '—';
  let formatter = cache.get(style);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('zh-CN', styles[style]);
    cache.set(style, formatter);
  }
  return formatter.format(at);
}
