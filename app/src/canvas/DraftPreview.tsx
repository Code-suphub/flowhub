import { useLayoutEffect, useRef, useState } from 'react';
import { LocalOverview } from '../surfaces/LocalOverview';
import { host, surfaceUrl, type Card, type Config, type FrameHandle, type Invoke, type Source } from './model';

// Render the installed card at its actual layout width, including its media queries.
// Draft frames have no navigation, configuration or container control capabilities.
function PluginPreview({ source, config, title, invoke, preview, glass, transparency }: {
  source: Source; config: Config; title: string; invoke?: Invoke; preview: string | null; glass: boolean; transparency: number;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const bridge = useRef<FrameHandle | null>(null);
  const initial = useRef({ config, title, preview: !invoke, snapshot: source.snapshot, editorPreview: true });
  useLayoutEffect(() => {
    const handle = host().FlowHubWidgetFrame.mount(frame.current!, {
      url: surfaceUrl(source, 'card', !!invoke, preview), persistent: true, context: initial.current, navigate: null,
      rpc: invoke ? async params => {
        const readDocker = source.id === 'docker' && params.action === 'snapshot';
        const readDevices = source.id === 'device-center' && params.action === 'management' &&
          (params.method === 'snapshot' || params.method === 'device_icons');
        if (!readDocker && !readDevices) throw Error('预览仅支持读取状态');
        return invoke('plugin_widget_rpc', { id: source.id, params });
      } : null,
    });
    bridge.current = handle;
    return () => { bridge.current = null; handle.dispose(); };
  }, [source, invoke, preview]);
  useLayoutEffect(() => { bridge.current?.setGlass(glass, transparency); }, [source, invoke, preview, glass, transparency]);
  useLayoutEffect(() => {
    bridge.current?.updateContext({ config, title, preview: !invoke, snapshot: source.snapshot, editorPreview: true });
  }, [config, title, source, invoke, preview]);
  return <iframe ref={frame} title="组件预览" tabIndex={-1} sandbox="allow-scripts" />;
}

export function DraftPreview({ source, card, config, title, invoke, preview, glass, transparency }: {
  source: Source; card?: Card; config: Config; title: string; invoke?: Invoke; preview: string | null; glass: boolean; transparency: number;
}) {
  const pane = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const width = card?.width ?? 384, height = card?.height ?? (source.builtin ? 320 : 360);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const box = entry.contentRect;
      setScale(Math.min(1, box.width / width, box.height / height));
    });
    observer.observe(pane.current!);
    return () => observer.disconnect();
  }, [width, height]);
  return <section className="draft-preview fh-widget-preview" aria-label="实时预览">
    <header>实时预览 <span>{width} × {height}</span></header>
    <div ref={pane} className="draft-space">
      <div className="draft-card fh-widget-preview-card" inert style={{width, height, transform: `translate(-50%, -50%) scale(${scale})`}}>
        {source.builtin ? <LocalOverview readOnly canvas={{boardId:'', cardId:'', title, config, waitForSave:async () => {}}} /> :
          <PluginPreview source={source} config={config} title={title} invoke={invoke} preview={preview} glass={glass} transparency={transparency} />}
      </div>
    </div>
  </section>;
}
