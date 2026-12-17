import { useRef, useState } from 'react';
import { AppWindowIcon, Layers2Icon } from 'lucide-react';
import { Select } from '../shared/controls';
import { Button, Input } from '../shared/ui';
import { write } from './api';
import { SettingsStore, useSettings } from './store';

type Item = {name: string; hidden: boolean; editable?: boolean; id?: string};
const choices = [
  {value: 'system', label: '系统收纳'},
  {value: 'hidden', label: '始终隐藏'},
];

export function MenuBarVisibility({store}: {store: SettingsStore}) {
  const state = useSettings(store);
  const plugins: Item[] = state.management.plugins ?? [];
  const [apps, setApps] = useState<Item[]>();
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState('');
  const inFlight = useRef(false);
  const blocked = store.editsLocked || Boolean(pending);
  const trusted = state.management.trusted === true;
  const visible = apps?.filter(item => item.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const hostDisabled = apps?.some(item => item.name === 'FlowHub' && item.hidden);

  async function update(item?: Item, hidden?: boolean) {
    if (inFlight.current || store.editsLocked || item?.editable === false ||
        (item && item.hidden === hidden) || (!item?.id && !trusted)) return;
    inFlight.current = true;
    setPending(item?.name || '读取应用列表');
    setError('');
    try {
      if (item?.id) {
        const result = await write<{preferences:{tray:boolean}}>('setMenuBarPluginHidden', item.id, hidden);
        if (result?.preferences?.tray !== !hidden) throw Error('未能确认插件图标状态，请刷新。');
        const {management} = store.snapshot();
        const next = (management.plugins as Item[]).map(row => row.id === item.id ? {...row, hidden:!result.preferences.tray} : row);
        store.patch({management:{...management, plugins:next}});
      } else {
        const result = await write<{items:Item[]}>('menuBarAppVisibility', item ? [item.name, hidden] : null);
        setApps(result.items);
      }
    } catch (reason) {
      if (!item?.id) setApps(undefined);
      setError(String(reason instanceof Error ? reason.message : reason));
    } finally {
      inFlight.current = false;
      setPending('');
    }
  }

  function row(item: Item, index: number) {
    const Icon = item.id ? Layers2Icon : AppWindowIcon;
    const host = !item.id && item.name === 'FlowHub';
    return <div key={item.id || item.name + ':' + index} className="settings-menu-item menu-visibility-row">
      <span className="settings-menu-icon"><Icon aria-hidden="true"/></span>
      <div className="settings-menu-copy">
        <strong>{item.name}</strong>
        {item.editable === false ? <small>同名或系统限制，请在系统设置中管理</small> :
          host ? <small>影响主图标和全部插件图标</small> : null}
      </div>
      <Select label={item.name + '菜单栏显示方式'} options={choices} value={item.hidden ? 'hidden' : 'system'}
        disabled={blocked || item.editable === false || (!item.id && !trusted)}
        onChange={value=>void update(item, value === 'hidden')}/>
    </div>;
  }

  return <div className="menu-visibility" aria-busy={Boolean(pending)}>
    <p className="settings-menu-status">系统收纳 · 空间不足时由 Mac 收起。始终隐藏 · 展开箭头后也不显示。修改立即生效。</p>
    {error && <p role="alert" className="settings-menu-status">{error}</p>}
    {pending && <p role="status" className="settings-menu-status">正在处理 · {pending}</p>}
    {plugins.length > 0 && <section aria-label="FlowHub 插件图标">
      <h3>FlowHub 插件</h3>
      {hostDisabled && <p className="settings-menu-status" role="status">系统已隐藏整个 FlowHub，恢复应用显示后各插件按下方设置生效。</p>}
      {plugins.map(row)}
    </section>}
    <section aria-label="应用图标">
      <div className="settings-menubar-heading">
        <h3>应用图标</h3>
        <Button className="ml-auto" size="sm" disabled={blocked || !trusted} onClick={()=>void update()}>{apps ? '重新读取' : '读取应用列表'}</Button>
      </div>
      <p className="settings-menu-status">{trusted ? '从系统设置的「菜单栏控制」读取，可能会打开系统设置。同一应用的图标一起调整。' : '授权辅助功能后可读取和修改应用图标。'}</p>
      {apps && <>
        <Input aria-label="筛选菜单栏应用" className="mt-2" type="search" placeholder="搜索应用" value={query} onChange={e=>setQuery(e.target.value)}/>
        {visible?.map(row)}
        {!visible?.length && <p className="settings-menu-empty">没有匹配的应用</p>}
      </>}
    </section>
  </div>;
}
