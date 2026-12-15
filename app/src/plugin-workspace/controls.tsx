import { solidMaterialQuery } from '../shared/material';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { EllipsisIcon, PuzzleIcon, GripVerticalIcon, XIcon } from 'lucide-react';
import { FeatureIcon, PluginIcon } from '../shared/FeatureIcon';
import { Button } from '../shared/ui';
import { dragWorkspace, inspectPlugin } from './native';
import { host, readonly, type InstalledPlugin } from '../settings/api';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '../components/ui/empty';

export function PluginPanelHeader({ title, onClose }: { title: string; onClose: () => void }) {
  return <header>
    <h1 title={title}>{title}</h1>
    <Button variant="ghost" size="icon-sm" aria-label="收起插件面板" title="收起插件面板" onClick={onClose}><XIcon aria-hidden="true" /></Button>
  </header>;
}

type PluginFrameProps = { module: string; onManage?: () => void };

export function PluginFrame(props: PluginFrameProps) {
  // The market is a first-party document. Give each selected plugin its own sandboxed frame.
  return <PluginFrameContent key={props.module} {...props} />;
}

function PluginFrameContent({ module, onManage }: PluginFrameProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const integration = host().FlowHubPluginIntegration;
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<'checking' | 'ready' | 'error'>('checking');
  useEffect(() => {
    if (!integration) return;
    const plugin = integration.getSnapshot().find(item => item.enabled && `plugin:${item.manifest.id}` === module);
    let active = true;
    async function check() {
      if (module.startsWith('plugin:') && !plugin) throw Error('找不到已启用的插件');
      if (!readonly() && plugin?.directory) {
        const candidate = await inspectPlugin(plugin.directory);
        if (candidate.manifest.id !== plugin.manifest.id || candidate.manifest.ui !== plugin.manifest.ui) throw Error('插件入口已变化，请先更新插件');
      }
      if (active) setStatus('ready');
    }
    void check().catch(() => { if (active) setStatus('error'); });
    return () => { active = false; };
  }, [integration, module, attempt]);
  useLayoutEffect(() => {
    const node = frame.current;
    if (status !== 'ready' || !node || !integration) return;
    const detach = integration.attach(node);
    integration.show(module);
    // The built-in market is transparent when embedded. Sandboxed plugin
    // documents need an explicit, presentation-only signal across origins.
    if (module === 'extensions') return detach;
    const root = document.documentElement;
    const reduced = window.matchMedia?.(solidMaterialQuery);
    const sync = () => {
      const enabled = root.dataset.nativeGlass === 'true' && root.hasAttribute('data-fh-glass-window') && !reduced?.matches;
      const percent = Number(root.dataset.fhTransparency);
      const transparency = enabled && Number.isInteger(percent) && percent >= 0 && percent <= 90 ? percent : undefined;
      node.contentWindow?.postMessage({type: 'flowhub:panel-glass', enabled, transparency}, '*');
    };
    const observer = new window.MutationObserver(sync);
    observer.observe(root, {attributes: true, attributeFilter: ['data-native-glass', 'data-fh-glass-window', 'data-fh-transparency']});
    node.addEventListener('load', sync);
    reduced?.addEventListener?.('change', sync);
    return () => {
      node.removeEventListener('load', sync);
      reduced?.removeEventListener?.('change', sync);
      observer.disconnect();
      detach();
    };
  }, [integration, module, status]);
  if (status === 'checking') return <p className="workspace-frame-loading" role="status">正在读取插件…</p>;
  if (status === 'error') {
    const retry = () => { setStatus('checking'); setAttempt(value => value + 1); };
    return <Empty className="workspace-frame-error" role="alert">
      <EmptyHeader>
        <EmptyTitle>插件文件不可用</EmptyTitle>
        <EmptyDescription>原安装目录可能已移动，或构建资源不完整。恢复原目录后可以重试；也可前往插件市场，在管理菜单中更换安装目录或重新安装。</EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row flex-wrap justify-center">
        <Button onClick={retry}>重试打开</Button>
        {onManage ? <Button onClick={onManage}>返回插件市场</Button> : null}
      </EmptyContent>
    </Empty>;
  }
  return <iframe ref={frame} id="pluginFrame" title="插件工作区" className="workspace-plugin-frame" sandbox={module === 'extensions' ? undefined : 'allow-scripts'} referrerPolicy="no-referrer" />;
}
export function PluginDock({ installed, busy, open, active, onSelect, onHide }: { installed: InstalledPlugin[]; busy: boolean; open: boolean; active: string; onSelect: (id: string) => void; onHide: () => void }) {
  const enabled = installed.filter(plugin => plugin.enabled);
  const visible = enabled.slice(0, 3), overflow = enabled.slice(3);
  return <nav className="fh-root settings-plugin-dock" aria-label="插件工作区">
    <Button className="workspace-drag-handle" aria-label="拖动插件栏" title="拖动插件栏" onPointerDown={event => { if (event.button === 0) void dragWorkspace()?.catch(console.error); }}><GripVerticalIcon aria-hidden="true" /></Button>
    <Button aria-label="插件市场" title="插件市场" aria-haspopup="dialog" aria-expanded={open && active === 'extensions'} aria-pressed={open && active === 'extensions'} disabled={busy} onClick={() => onSelect('extensions')}><FeatureIcon icon={PuzzleIcon} tone="violet" /></Button>
    {enabled.length ? <span className="settings-dock-divider" aria-hidden="true" /> : null}
    {visible.map(plugin => <Button className="settings-dock-plugin" key={plugin.manifest.id} title={plugin.manifest.name} aria-label={plugin.manifest.name} disabled={busy} aria-haspopup="dialog" aria-expanded={open && active === `plugin:${plugin.manifest.id}`} aria-pressed={open && active === `plugin:${plugin.manifest.id}`} onClick={() => onSelect(`plugin:${plugin.manifest.id}`)}><PluginIcon id={plugin.manifest.id} /><span className="settings-dock-label">{plugin.manifest.name}</span></Button>)}
    {overflow.length ? <Button className="settings-dock-more" aria-label={`更多插件（${overflow.length}）`} aria-haspopup="dialog" aria-expanded={open && active === 'overflow'} onClick={() => onSelect('overflow')}><EllipsisIcon aria-hidden="true" /></Button> : null}
    <Button className="workspace-hide" aria-label="隐藏插件栏" title="隐藏插件栏（可从设置重新打开）" onClick={onHide}><XIcon aria-hidden="true" /></Button>
  </nav>;
}
