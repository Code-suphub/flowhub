import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Button } from '../shared/ui';
import { AppearancePicker } from '../shared/Appearance';
import { invoke, nativeHost } from '../shared/native';
import { canvasReturnUrl, previewDetailUrl, previewDirectory } from '../canvas/detail-navigation';
import { defaultTransparency, validTransparency } from '../canvas/glass';

type Material = { enabled: boolean; transparency: number };
type Context = { plugin: string; url: string; context: Record<string, unknown>; revision?: number; contentRevision?: number; returnToOverview?: boolean; material?: Material };
type FrameHandle = { dispose(): void; setGlass(enabled: boolean): void; updateContext(context: Record<string, unknown>): void };
interface FrameBridge { mount(frame: HTMLIFrameElement, options: { detail: true; url: string; context: Record<string, unknown>; rpc: ((params: unknown) => Promise<unknown>) | null; closeDetail?: () => void; navigate?: (action:string,selection?:Record<string,unknown>)=>void }): FrameHandle }

export function PluginDetail() {
  const frame = useRef<HTMLIFrameElement>(null), alive = useRef(true), actionPending = useRef(false);
  const [notice, setNotice] = useState(''), [title, setTitle] = useState('插件详情'), [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0), [busy, setBusy] = useState(false);
  const [frameVersion, setFrameVersion] = useState(0);
  const [returnToOverview, setReturnToOverview] = useState(false);
  const [failureAction, setFailureAction] = useState<'load' | 'return' | 'close'>('load'), noticeKind = useRef<'load' | 'return' | 'close'>('load');
  const available = Boolean(nativeHost()?.core?.invoke);
  const studio = !available && document.documentElement.hasAttribute('data-widget-studio');
  const [material, setMaterial] = useState<Material>({enabled: studio, transparency: defaultTransparency});
  const [backdrop, setBackdrop] = useState(false);
  const materialRevision = useRef(0);
  const currentBridge = useRef<FrameHandle | undefined>(undefined);
  const glass = backdrop && material.enabled;
  const glassActive = useRef(false);
  useEffect(() => {
    const root = document.documentElement;
    const reduced = window.matchMedia?.('(prefers-reduced-transparency: reduce)');
    const sync = () => setBackdrop((studio || root.dataset.nativeGlass === 'true') && !reduced?.matches);
    const receive = (event: Event) => {
      const next = (event as CustomEvent<Material>).detail;
      if (typeof next?.enabled !== 'boolean' || !validTransparency(next.transparency)) return;
      materialRevision.current++;
      setMaterial(next);
    };
    const observer = new MutationObserver(sync);
    observer.observe(root, {attributes:true, attributeFilter:['data-native-glass']});
    reduced?.addEventListener('change', sync);
    window.addEventListener('flowhub:detail-material', receive);
    sync();
    return () => {
      observer.disconnect();
      reduced?.removeEventListener('change', sync);
      window.removeEventListener('flowhub:detail-material', receive);
    };
  }, [studio]);
  useEffect(() => {
    glassActive.current = glass;
    currentBridge.current?.setGlass?.(glass);
  }, [glass]);
  const back = canvasReturnUrl(new URLSearchParams(location.search).get('returnTo'), location.href);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    let active = true, bridge: FrameHandle | undefined, mountedKey = '', request = 0, acceptedRevision = -1, ready = false, loadFailed = false;
    let timer: number | undefined;
    const abort = new AbortController();
    setNotice(''); setLoading(true); setFailureAction('load'); noticeKind.current = 'load';
    const onReady = (event: MessageEvent) => {
      const node = frame.current;
      if (!active || !node || event.source !== node.contentWindow || event.data?.type !== 'flowhub:widget-ready') return;
      const token = new URL(node.src || location.href).hash.slice(1);
      if (!token || event.data.token !== new URLSearchParams(token).get('flowhubWidgetToken')) return;
      ready = true; clearTimeout(timer); setLoading(false);
      if (!loadFailed && noticeKind.current === 'load') setNotice('');
    };
    window.addEventListener('message', onReady);
    async function load() {
      const sequence = ++request, previousMaterial = materialRevision.current;
      try {
        let data: Context;
        if (available) data = await invoke<Context>('plugin_canvas_api', { action: 'detailContext', payload: {} });
        else {
          const query = new URLSearchParams(location.search), base = previewDirectory(query.get('preview'));
          let source;
          try {
            const response = await fetch(new URL('widget-preview.json', base), { signal: abort.signal });
            if (!response.ok) throw Error();
            source = await response.json();
          } catch { throw Error('无法读取插件预览，请确认预览服务已启动且地址可访问。'); }
          let config: unknown;
          try { config = JSON.parse(query.get('config') || '{}'); } catch { throw Error('详情配置无效，请返回画布重新打开。'); }
          if (!config || typeof config !== 'object' || Array.isArray(config) || JSON.stringify(config).length > 65536) throw Error('详情配置无效，请返回画布重新打开。');
          data = { plugin: source.id, url: previewDetailUrl(source.widget?.detail, base), context: { config, title: (query.get('title') || '').slice(0, 120), snapshot: source.snapshot, preview: true } };
        }
        if (!active || sequence !== request || !frame.current) return;
        if (!data || typeof data.plugin !== 'string' || !data.plugin || typeof data.url !== 'string' || !data.context || typeof data.context !== 'object') throw Error('插件详情上下文无效。');
        const revision = data.revision ?? 0;
        if (!Number.isFinite(revision) || revision < acceptedRevision) return;
        acceptedRevision = revision;
        if (data.material && previousMaterial === materialRevision.current) setMaterial(data.material);
        setReturnToOverview(data.returnToOverview === true);
        const host = (window as Window & { FlowHubWidgetFrame?: FrameBridge }).FlowHubWidgetFrame;
        if (!host) throw Error('插件安全桥未加载，请重试。');
        const key = JSON.stringify([data.plugin, data.url, data.contentRevision ?? 0]);
        const frameContext=available?{...data.context,canCloseDetail:true}:data.context;
        if (bridge && mountedKey === key) bridge.updateContext(frameContext);
        else {
          bridge?.dispose(); bridge = undefined; ready = false; clearTimeout(timer);
          // A new token alone only changes the URL fragment and can leave the old plugin document alive.
          flushSync(() => { setFrameVersion(version => version + 1); setLoading(true); });
          const node = frame.current;
          if (!node) return;
          bridge = host.mount(node, { detail: true, url: data.url, context:frameContext, rpc: available ? params => invoke('plugin_widget_rpc', { id: data.plugin, params }) : null,
            navigate:available && data.plugin==='resource-monitor' ? (action,selection)=>{
              if(action!=='detail'||typeof selection?.groupId!=='string'||!selection.groupId.startsWith('system:'))return;
              void invoke('plugin_canvas_api',{action:'switchHistory',payload:{groupId:selection.groupId}})
                .catch(error=>{if(active)setNotice(String(error));});
            }:undefined,
            closeDetail:available?()=>void leave(true):undefined });
          currentBridge.current = bridge;
          bridge.setGlass?.(glassActive.current);
          mountedKey = key;
          timer = window.setTimeout(() => {
            if (active && !ready) { noticeKind.current = 'load'; setFailureAction('load'); setLoading(false); setNotice('插件详情未就绪，请重试或返回。'); }
          }, 10000);
        }
        setTitle(typeof data.context.title === 'string' && data.context.title ? data.context.title : '插件详情');
        loadFailed = false;
        if (ready) setLoading(false);
        if (noticeKind.current === 'load') setNotice('');
      } catch (error) {
        if (active && sequence === request) { loadFailed = true; noticeKind.current = 'load'; setFailureAction('load'); setLoading(false); setNotice(`无法打开插件详情：${error instanceof Error ? error.message : String(error)}`); }
      }
    }
    const update = () => { void load(); };
    if (available) window.addEventListener('flowhub:detail-context-changed', update);
    void load();
    return () => {
      active = false; abort.abort(); clearTimeout(timer); bridge?.dispose(); currentBridge.current = undefined;
      window.removeEventListener('message', onReady); window.removeEventListener('flowhub:detail-context-changed', update);
    };
  }, [available, attempt]);
  async function leave(close = false) {
    if (actionPending.current) return;
    if (!available) { location.href = back; return; }
    actionPending.current = true; setBusy(true);
    try { await invoke('plugin_canvas_api', { action: close ? 'detailClose' : 'detailReturn', payload: {} }); }
    catch (error) { if (alive.current) { noticeKind.current = close ? 'close' : 'return'; setFailureAction(noticeKind.current); setNotice(`无法${close ? '关闭详情' : returnToOverview ? '返回本机概览' : '返回画布'}：${error instanceof Error ? error.message : String(error)}`); } }
    finally { actionPending.current = false; if (alive.current) setBusy(false); }
  }
  return <main className="fh-root fh-detail-page" data-detail-glass={glass}
    style={{ '--fh-card-transparency': material.transparency + '%' } as React.CSSProperties}>
    {!available || notice ? <header className="fh-detail-toolbar">
      <Button disabled={busy} onClick={() => void leave()}>{returnToOverview ? '返回本机概览' : '返回画布'}</Button>
      <h1>{title}</h1>
      {studio && <AppearancePicker />}
      {available ? <Button disabled={busy} onClick={() => void leave(true)}>关闭详情</Button> : <span className="fh-detail-preview">浏览器预览 · 只读</span>}
    </header> : null}
    {loading ? <p className="fh-detail-loading" role="status">正在加载详情…</p> : null}
    {notice ? <div className="fh-detail-error" role="alert"><p>{notice}</p><Button disabled={busy} onClick={() => { if (failureAction === 'load') setAttempt(value => value + 1); else void leave(failureAction === 'close'); }}>{failureAction === 'load' ? '重试加载' : failureAction === 'close' ? '重试关闭' : '重试返回'}</Button></div> : null}
    <iframe key={frameVersion} ref={frame} title={title} sandbox="allow-scripts" hidden={Boolean(notice) && failureAction === 'load'}/>
  </main>;
}
