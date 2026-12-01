import { useEffect, useState } from 'react';
import { Select } from '../shared/controls';
import { Row } from './fields';
import { host, readonly } from './api';

const themes = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
];

function readTheme(fallback = 'system') {
  return {
    value: host().FlowHubTheme?.get() || fallback,
    resolved: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
  };
}

/**
 * 渲染外观主题选择行，仅在跟随系统时用辅助说明提示当前实际应用的明暗模式。
 */
export function Theme() {
  const [{ value, resolved }, setTheme] = useState(readTheme);
  useEffect(() => {
    const sync = () => setTheme(readTheme());
    const message = (event: MessageEvent) => { if (event.data?.type === 'flowhub:theme') sync(); };
    window.addEventListener('flowhub-theme-change', sync); window.addEventListener('flowhub:theme', sync); window.addEventListener('message', message);
    return () => { window.removeEventListener('flowhub-theme-change', sync); window.removeEventListener('flowhub:theme', sync); window.removeEventListener('message', message); };
  }, []);

  const preview = readonly();
  const noteParts = [
    value === 'system' ? `当前为${resolved === 'dark' ? '深色' : '浅色'}主题` : '',
    preview ? '仅在此浏览器生效' : '',
  ].filter(Boolean);
  return <Row label="外观主题" note={noteParts.join(' · ') || undefined}>
      <Select label="外观主题" value={value} options={themes} onChange={next => {
        host().FlowHubTheme?.set(next);
        setTheme(readTheme(next));
      }} />
  </Row>;
}
