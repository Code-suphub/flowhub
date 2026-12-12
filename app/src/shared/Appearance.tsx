import { useEffect, useState } from 'react';
import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '../components/ui/radio-group';

export const themes = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '雾银' },
  { value: 'dark', label: '烟晶' },
];

const themeHost = () => (window as Window & {
  FlowHubTheme?: { get(): string; set(value: string): void };
}).FlowHubTheme;

function readTheme() {
  return {
    value: themeHost()?.get() ?? 'system',
    resolved: document.documentElement.dataset.theme === 'dark' ? '烟晶' : '雾银',
  };
}

export function useAppearance() {
  const [theme, update] = useState(readTheme);
  useEffect(() => {
    const sync = () => update(readTheme());
    window.addEventListener('flowhub-theme-change', sync);
    window.addEventListener('flowhub:theme', sync);
    return () => {
      window.removeEventListener('flowhub-theme-change', sync);
      window.removeEventListener('flowhub:theme', sync);
    };
  }, []);
  return { ...theme, change(next: string) {
    themeHost()?.set(next);
    update(readTheme());
  } };
}

export function AppearancePicker() {
  const { value, change } = useAppearance();
  return <RadioGroup className="fh-appearance" aria-label="全局外观" value={value}
    onValueChange={next => change(String(next))}>
    {themes.map(item => <Radio.Root key={item.value} value={item.value} data-tone={item.value}>
      <span aria-hidden="true" />{item.label}
    </Radio.Root>)}
  </RadioGroup>;
}
