import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArrowUpRightIcon, ChartLineIcon, MonitorIcon } from 'lucide-react';
import { Button } from '../shared/ui';
import { Select } from '../shared/controls';
import { invoke, nativeHost } from '../shared/native';

const positions = [
  { value: 'left', label: '左侧' },
  { value: 'bottom', label: '底部' },
  { value: 'right', label: '右侧' },
] as const;

interface Desktop {
  displays: {id: number | null; name: string; primary: boolean; dockReachable: boolean}[];
  separateSpaces: boolean;
  dock: {position: typeof positions[number]['value']; managed: boolean; autoHide: boolean} | null;
  dockDisplay: number | null;
  error: string | null;
}
interface Resources {
  at: number | null;
  stale: boolean;
  history: boolean;
  error?: string | null;
  system?: {
    cpuUsage?: number; pressure?: string;
    usedMemory?: number; totalMemory?: number; swapUsed?: number;
    startupDisk?: {totalBytes: number; availableBytes: number};
  } | null;
}

const overview = <T,>(action: string, args?: Record<string, unknown>) => invoke<T>('local_overview_api', {action, ...args});
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const known = (value: number | undefined): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
function bytes(value?: number) {
  if (!known(value)) return '—';
  return value < 2 ** 30 ? `${(value / 2 ** 20).toFixed(0)} MiB` : `${(value / 2 ** 30).toFixed(2)} GiB`;
}
function diskCapacity(disk: NonNullable<Resources['system']>['startupDisk']) {
  if (!disk || !known(disk.totalBytes) || !known(disk.availableBytes) ||
      disk.totalBytes === 0 || disk.availableBytes > disk.totalBytes) return '—';
  const factor = disk.totalBytes >= 1e12 ? 1e12 : 1e9;
  const precision = factor === 1e12 ? 2 : 1;
  return `${((disk.totalBytes - disk.availableBytes) / factor).toFixed(precision)} / ${(disk.totalBytes / factor).toFixed(precision)} ${factor === 1e12 ? 'TB' : 'GB'}`;
}

type CanvasCard = { boardId: string; cardId: string; title: string; waitForSave: () => Promise<void> };

export function LocalOverview({ canvas, active = true, readOnly = false }: {
  canvas?: CanvasCard; active?: boolean; readOnly?: boolean;
} = {}) {
  const id = useId();
  const Heading = canvas ? 'h2' : 'h1';
  const Container = canvas ? 'div' : 'main';
  const controlsDisabled = readOnly || !active;
  const canvasSource = canvas ? { boardId: canvas.boardId, cardId: canvas.cardId } : undefined;
  const native = Boolean(nativeHost()?.core?.invoke);
  const [desktop, setDesktop] = useState<Desktop>();
  const [resources, setResources] = useState<Resources>();
  const [desktopError, setDesktopError] = useState('');
  const [resourcesError, setResourcesError] = useState('');
  const [actionError, setActionError] = useState('');
  const [dockFeedback, setDockFeedback] = useState('');
  const [dockAction, setDockAction] = useState<'setDock' | 'moveDock' | null>(null);
  const alive = useRef(false);
  const desktopRead = useRef<Promise<void> | undefined>(undefined);
  const resourcesPending = useRef(false);
  const dockWriting = useRef(false);
  const readDesktop = useCallback(() => {
    if (dockWriting.current || desktopRead.current) return desktopRead.current;
    const request = overview<Desktop>('desktop').then(
      value => { if (alive.current) { setDesktop(value); setDesktopError(''); } },
      error => { if (alive.current) setDesktopError(errorText(error)); },
    ).finally(() => { desktopRead.current = undefined; });
    desktopRead.current = request;
    return request;
  }, []);
  const readResources = useCallback(async () => {
    if (resourcesPending.current) return;
    resourcesPending.current = true;
    try {
      const value = await overview<Resources>('resources');
      if (alive.current) { setResources(value); setResourcesError(''); }
    } catch (error) {
      if (alive.current) setResourcesError(errorText(error));
    } finally {
      resourcesPending.current = false;
    }
  }, []);
  const refresh = useCallback(() => {
    if (native && active && !document.hidden) { void readDesktop(); void readResources(); }
  }, [native, active, readDesktop, readResources]);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (!native || !active) return;
    refresh();
    const timer = window.setInterval(refresh, 5000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [native, active, refresh]);

  async function changeDock(action: 'setDock' | 'moveDock', params: Record<string, unknown>) {
    if (!native || controlsDisabled || dockWriting.current || !desktop?.dock || desktopError) return;
    dockWriting.current = true;
    setDockAction(action);
    setDockFeedback('');
    try {
      await desktopRead.current;
      await canvas?.waitForSave();
      if (!alive.current) return;
      const saved = await overview<{warning?: string} | null>(action, {...params, ...canvasSource});
      if (alive.current) setDockFeedback(saved?.warning || '');
    } catch (error) {
      if (alive.current) setDockFeedback(errorText(error));
    } finally {
      dockWriting.current = false;
      if (alive.current) {
        await readDesktop();
        if (alive.current) setDockAction(null);
      }
    }
  }

  async function openResource(action: 'history' | 'openMonitor', metric?: string) {
    if (controlsDisabled) return;
    setActionError('');
    try {
      await canvas?.waitForSave();
      if (alive.current) await overview(action, {metric, ...canvasSource});
    }
    catch (error) { if (alive.current) setActionError(errorText(error)); }
  }

  const dock = desktop?.dock;
  const dockScreen = desktop?.dockDisplay == null ? undefined : desktop.displays[desktop.dockDisplay];
  const destinations = desktop?.separateSpaces ? desktop.displays.filter(display => display.id != null && display.dockReachable && display !== dockScreen) : [];
  const showSwitch = canvas && desktop && desktop.displays.length > 1;
  const switchHint = !desktop?.separateSpaces ? '需开启「显示器具有单独的空间」并重新登录' :
    !destinations.length && dock && !desktopError ? '其他屏幕没有可用的 Dock 停靠边缘' : '';
  const switchDisabled = !native || controlsDisabled || !!dockAction || !!desktopError || !dock || !!switchHint;
  const pressureLabels: Record<string, string> = {normal: '正常', warning: '偏高', critical: '高'};
  const system = resources?.system;
  const metrics = [
    { id: 'cpu', name: '整机 CPU', value: known(system?.cpuUsage) ? `${system.cpuUsage.toFixed(1)}%` : '—' },
    { id: 'memory', name: '物理内存', hint: '已用 / 总容量', value: `${bytes(system?.usedMemory)} / ${bytes(system?.totalMemory)}` },
    { id: 'pressure', name: '内存压力', value: pressureLabels[system?.pressure ?? ''] ?? '—',
      tone: system?.pressure === 'critical' ? 'local-pressure-critical' : system?.pressure === 'warning' ? 'local-pressure-warning' : undefined },
    { id: 'swap', name: '已用交换空间', value: bytes(system?.swapUsed) },
    { id: 'disk', name: '启动盘', hint: '已用 / 总容量', value: diskCapacity(system?.startupDisk),
      title: known(system?.startupDisk?.availableBytes) ? `可用 ${(system.startupDisk.availableBytes / 1e9).toFixed(1)} GB` : undefined },
  ];
  const resourceStatus = resourcesError || resources?.error ||
    (!native ? '浏览器预览' : !resources?.at ? '等待资源监控采样' :
      `${new Date(resources.at).toLocaleTimeString()} 更新${resources.stale ? ' · 采样已过期' : ''}`);

  const dockStatus = desktopError || desktop?.error || dockFeedback || (dock?.managed ? 'Dock 停靠位置由系统策略管理' : '');
  const dockLocation = dockScreen?.name || (dock?.autoHide ? '自动隐藏' : dock ? '未定位到显示器' : native && !desktop ? '正在读取…' : '—');

  return <Container className={canvas ? 'fh-local-overview local-overview-card' : 'fh-root fh-local-overview'}>
    <header className="flex flex-wrap items-center justify-between gap-2">
      <Heading>{canvas?.title || '本机概览'}</Heading>
      {canvas ? <Button size="sm" variant="ghost" disabled={!native || controlsDisabled || !resources || !!resourcesError}
        onClick={() => void openResource('openMonitor')}>资源监控 <ArrowUpRightIcon aria-hidden="true"/></Button>
        : <Button size="sm" disabled={!native} onClick={refresh}>刷新</Button>}
    </header>
    <div className="local-overview-desktop grid gap-3">
      {!canvas ? <section aria-labelledby={id + "-displays"} className="local-overview-section">
        <h2 id={id + "-displays"}>显示器</h2>
        {desktop?.displays.length ? <ul className="local-overview-displays">
          {desktop.displays.map((display, index) => <li key={index} className="flex min-w-0 items-start gap-2">
            <MonitorIcon size={16} aria-hidden="true" className="mt-0.5 shrink-0"/>
            <span className="min-w-0">
              <strong>{display.name}</strong>
              {display.primary || dockScreen === display ? <small className="fh-muted">
                {[display.primary ? '主显示器' : '', dockScreen === display ? '当前 Dock' : ''].filter(Boolean).join(' · ')}
              </small> : null}
            </span>
          </li>)}
        </ul> : <p className="fh-muted">{desktopError || (desktop ? '未发现显示器' : native ? '正在读取…' : '浏览器预览')}</p>}
      </section> : null}
      <section aria-labelledby={id + "-dock"} className="local-overview-section">
        <div className="min-w-0">
          <h2 id={id + "-dock"}>{canvas ? 'Dock 所在屏幕' : '桌面与 Dock'}</h2>
          <p className="local-dock-location" title={dockLocation} aria-live="polite">{dockLocation}</p>
        </div>
        <div className="local-dock-actions flex flex-wrap items-center gap-2">
          <label htmlFor={id + "-dock-position"} className={canvas ? 'sr-only' : 'fh-muted'}>停靠位置</label>
          <Select id={id + "-dock-position"} label="停靠位置" options={positions} value={dock?.position ?? ''}
            valueLabel={dockAction === 'setDock' ? '切换中…' : undefined} disabled={!native || controlsDisabled || !dock || dock.managed || !!dockAction || !!desktopError}
            onChange={position => { if (dock && !dock.managed && position !== dock.position) void changeDock('setDock', {position}); }}/>
          {showSwitch ? destinations.length > 1 ?
            <Select label="切换屏幕" value="" valueLabel={dockAction === 'moveDock' ? '切换中…' : '切换屏幕'}
              options={destinations.map(display => ({value: String(display.id), label: display.name}))}
              disabled={switchDisabled} onChange={value => void changeDock('moveDock', {displayId: Number(value)})} /> :
            <Button size="sm" className="local-dock-switch-button" disabled={switchDisabled || destinations.length === 0}
              aria-label={destinations[0] ? `切换屏幕到 ${destinations[0].name}` : '切换屏幕'}
              title={destinations[0] ? `将 Dock 移到 ${destinations[0].name}` : undefined}
              aria-describedby={switchHint ? id + '-switch-hint' : undefined}
              onClick={() => void changeDock('moveDock', {displayId: destinations[0].id})}>
              {dockAction === 'moveDock' ? '切换中…' : '切换屏幕'}
            </Button> : null}
        </div>
        {showSwitch && switchHint ? <p id={id + '-switch-hint'} className="local-dock-status local-dock-switch-hint fh-muted">{switchHint}</p> : null}
        {dockStatus ? <p role="status" className="fh-muted local-dock-status">{dockStatus}</p> : null}
      </section>
    </div>
    <section aria-label={canvas ? '整机资源' : undefined} aria-labelledby={canvas ? undefined : id + "-resources"} className="local-overview-section local-overview-resources">
      {!canvas ? <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={id + "-resources"}>整机资源</h2>
        <Button size="sm" variant="ghost" disabled={!native || !resources || !!resourcesError}
          onClick={() => void openResource('openMonitor')}>打开资源监控 <ArrowUpRightIcon aria-hidden="true"/></Button>
      </div> : null}
      <dl className="local-overview-metrics">
        {metrics.map(metric => <div key={metric.id}>
          <dt>{metric.name}{metric.hint ? <small className={canvas ? 'sr-only' : undefined}>{metric.hint}</small> : null}</dt>
          <dd title={metric.title} className={metric.tone}>{metric.value}</dd>
          {metric.id !== 'pressure' ? <Button size={canvas ? 'icon-sm' : 'sm'} variant="ghost" title={canvas ? `查看${metric.name}历史曲线` : undefined}
            aria-label={`查看${metric.name}历史曲线`} disabled={!native || controlsDisabled || !resources?.history || !!resourcesError}
            onClick={() => void openResource('history', metric.id)}>{canvas ? <ChartLineIcon aria-hidden="true"/> : '历史曲线'}</Button> : null}
        </div>)}
      </dl>
      <p className="fh-muted" role={resourcesError ? 'alert' : undefined}>{resourceStatus}</p>
      {actionError ? <p role="alert">{actionError}</p> : null}
    </section>
  </Container>;
}
