export const overviewMetrics = [
  { id: 'cpu', label: '整机 CPU' },
  { id: 'memory', label: '物理内存' },
  { id: 'disk', label: '启动盘' },
] as const;

export function overviewOptions(config: Record<string, unknown> = {}) {
  const order = Array.isArray(config.metricOrder) ? config.metricOrder : [];
  const hidden = Array.isArray(config.hiddenMetrics) ? config.hiddenMetrics : [];
  const all = overviewMetrics.map(item => item.id);
  const metricOrder = [...new Set([...order, ...all])].filter((id): id is typeof all[number] => all.includes(id));
  // Never leave an empty resource section, even after loading a malformed layout.
  const hiddenMetrics = metricOrder.filter(id => hidden.includes(id)).slice(0, all.length - 1);
  return { metricOrder, hiddenMetrics, showDock: config.showDock !== false, showStatus: config.showStatus !== false, showAudio: config.showAudio !== false };
}
