import { formatTimestamp } from '../shared/time';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArrowUpRightIcon, MonitorIcon } from 'lucide-react';
import { Toggle } from '@base-ui/react/toggle';
import { ToggleGroup } from '@base-ui/react/toggle-group';
import { Button } from '../shared/ui';
import { Select, Switch } from '../shared/controls';
import { invoke, nativeHost } from '../shared/native';
import { DockDisplayMap, type DockPosition, type OverviewDisplay } from './DockDisplayMap';
import { AudioOverview, OverviewEvents, type AudioSnapshot } from './AudioOverview';
import { overviewOptions } from './overview-options';

const positions = [
  { value: 'left', label: '左侧' },
  { value: 'bottom', label: '底部' },
  { value: 'right', label: '右侧' },
] as const;

interface Desktop {
  displays: OverviewDisplay[];
  separateSpaces: boolean;
  dock: {position: DockPosition; managed: boolean; autoHide: boolean; autoHideManaged?: boolean} | null;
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

const nativeOverview = <T,>(action: string, args?: Record<string, unknown>) => invoke<T>('local_overview_api', {action, ...args});
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const known = (value: number | undefined): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
function bytes(value?: number) {
  if (!known(value)) return '—';
  return value < 2 ** 30 ? `${(value / 2 ** 20).toFixed(0)} MiB` : `${(value / 2 ** 30).toFixed(2)} GiB`;
}
function diskSummary(disk: NonNullable<Resources['system']>['startupDisk']) {
  if (!disk || !known(disk.totalBytes) || !known(disk.availableBytes) ||
      disk.totalBytes === 0 || disk.availableBytes > disk.totalBytes) return { capacity: '—', percent: '—' };
  const used = disk.totalBytes - disk.availableBytes;
  const factor = disk.totalBytes >= 1e12 ? 1e12 : 1e9;
  const precision = factor === 1e12 ? 2 : 1;
  return {
    capacity: `${(used / factor).toFixed(precision)} / ${(disk.totalBytes / factor).toFixed(precision)} ${factor === 1e12 ? 'TB' : 'GB'}`,
    percent: `${Math.round(used / disk.totalBytes * 100)}%`,
  };
}

const STACKED_CARD_HEIGHT = 540;

type CanvasCard = { boardId: string; cardId: string; title: string; config?: Record<string, unknown>; height?: number; waitForSave: () => Promise<void> };

type Point = {at:number;cpu?:number;memoryUsed?:number;diskUsed?:number;swapUsed?:number};
type Trends = {system:Point[];disk:Point[]};
const trendFields = {cpu:'cpu',memory:'memoryUsed',swap:'swapUsed',disk:'diskUsed'} as const;
function Trend({trends,metric}:{trends?:Trends;metric:string}){
  const field = trendFields[metric as keyof typeof trendFields];
  if(!field)return null;
  const points=trends?.[metric==='disk'?'disk':'system']??[];
  const values=points.map(point=>point[field]).filter((v):v is number=>typeof v==='number'&&Number.isFinite(v));
  const min=Math.min(...values),max=Math.max(...values);
  let previous=0, path='';
  const end=points.at(-1)?.at??0;
  for(const point of points){
    const value=point[field];
    if(value==null||!Number.isFinite(value)){previous=0;continue;}
    const x=100-(end-point.at)/72000;
    const y=max===min?12:21-18*(value-min)/(max-min);
    path+=(previous&&point.at-previous<=95000?'L':'M')+x.toFixed(2)+','+y.toFixed(2);
    previous=point.at;
  }
  return <svg aria-hidden="true" className="local-trend" data-metric={metric} viewBox="0 0 100 24" preserveAspectRatio="none">
    <path d={path.includes('L')?path:'M0,12H100'} strokeDasharray={path.includes('L')?undefined:'2 5'} opacity={path.includes('L')?1:.35}
      stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinejoin="round" vectorEffect="non-scaling-stroke"/>
  </svg>;
}

export function LocalOverview({ canvas, active = true, readOnly = false, request }: {
  canvas?: CanvasCard; active?: boolean; readOnly?: boolean;
  request?: typeof nativeOverview;
} = {}) {
  const overview = request ?? nativeOverview;
  const id = useId();
  const Heading = canvas ? 'h2' : 'h1';
  const Container = canvas ? 'div' : 'main';
  const controlsDisabled = readOnly || !active;
  const canvasSource = canvas ? { boardId: canvas.boardId, cardId: canvas.cardId } : undefined;
  const native = Boolean(request || nativeHost()?.core?.invoke);
  const [desktop, setDesktop] = useState<Desktop>();
  const [resources, setResources] = useState<Resources>();
  const [audio, setAudio] = useState<AudioSnapshot>();
  const [audioError, setAudioError] = useState('');
  const [cardTab, setCardTab] = useState<'overview' | 'audio'>('overview');
  const [trends,setTrends] = useState<Trends>();
  useEffect(()=>{
    if(!native||!active||!resources?.history)return;
    let disposed=false, pending=false;
    const update=async()=>{
      if(document.hidden||pending)return;
      pending=true;
      try{
        const next=await overview<Trends>('trends');
        if(!disposed)setTrends(next);
      }catch{if(!disposed)setTrends(undefined);}
      finally{pending=false;}
    };
    void update();
    const timer=setInterval(update,60000);
    document.addEventListener('visibilitychange',update);
    return ()=>{disposed=true;clearInterval(timer);document.removeEventListener('visibilitychange',update);};
  },[active,native,overview,resources?.history]);
  const [desktopError, setDesktopError] = useState('');
  const [resourcesError, setResourcesError] = useState('');
  const [actionError, setActionError] = useState('');
  const [dockFeedback, setDockFeedback] = useState('');
  const [dockAction, setDockAction] = useState<'setDock' | 'moveDock' | null>(null);
  const alive = useRef(false);
  const desktopRead = useRef<Promise<void> | undefined>(undefined);
  const resourcesPending = useRef(false);
  const audioPending = useRef(false);
  const dockWriting = useRef(false);
  const readAudio = useCallback(async () => {
    if (audioPending.current) return;
    audioPending.current = true;
    try {
      const value = await overview<AudioSnapshot>('audio');
      if (alive.current) { setAudio(value); setAudioError(''); }
    } catch (error) {
      if (alive.current) setAudioError(errorText(error));
    } finally {
      audioPending.current = false;
    }
  }, [overview]);
  const readDesktop = useCallback(() => {
    if (dockWriting.current || desktopRead.current) return desktopRead.current;
    const request = overview<Desktop>('desktop').then(
      value => { if (alive.current) { setDesktop(value); setDesktopError(''); } },
      error => { if (alive.current) setDesktopError(errorText(error)); },
    ).finally(() => { desktopRead.current = undefined; });
    desktopRead.current = request;
    return request;
  }, [overview]);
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
  }, [overview]);
  const refresh = useCallback(() => {
    if (native && active && !document.hidden) { void readDesktop(); void readResources(); void readAudio(); }
  }, [native, active, readDesktop, readResources, readAudio]);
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

  async function runAudioAction(
    action: 'setAudioDevice' | 'setAudioVolume' | 'setAudioMute' | 'clearAudioEvents',
    params?: Record<string, unknown>,
  ) {
    if (!native || controlsDisabled) return;
    await canvas?.waitForSave();
    if (!alive.current) return;
    const next = await overview<AudioSnapshot>(action, { ...params, ...canvasSource });
    if (alive.current) { setAudio(next); setAudioError(''); }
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
  const switchHint = desktop && desktop.displays.length > 1 && dock && !desktopError
    ? !desktop.separateSpaces ? '需开启「显示器具有单独的空间」并重新登录' :
      !destinations.length ? '其他屏幕没有可用的 Dock 停靠边缘' : ''
    : '';
  const switchDisabled = !native || controlsDisabled || !!dockAction || !!desktopError || !dock || !!switchHint;
  const positionDisabled = !native || controlsDisabled || !dock || dock.managed || !!dockAction || !!desktopError;
  const historyDisabled = !native || controlsDisabled || !resources?.history || !!resourcesError;
  function setPosition(position: string) {
    if (!positionDisabled && position !== dock?.position) void changeDock('setDock', {position});
  }
  function moveDock(display: OverviewDisplay) {
    if (!switchDisabled && display.id != null && destinations.includes(display)) {
      void changeDock('moveDock', {displayId: display.id});
    }
  }
  const pressureLabels: Record<string, string> = {normal: '正常', warning: '偏高', critical: '高'};
  const system = resources?.system;
  const cpu = known(system?.cpuUsage) ? `${system.cpuUsage.toFixed(1)}%` : '—';
  const memoryUsed = bytes(system?.usedMemory);
  const [memoryAmount, memoryUnit] = memoryUsed.split(' ');
  const memoryTotal = bytes(system?.totalMemory);
  const pressure = pressureLabels[system?.pressure ?? ''] ?? '—';
  const pressureTone = system?.pressure === 'critical' ? 'local-pressure-critical' :
    system?.pressure === 'warning' ? 'local-pressure-warning' : undefined;
  const swap = bytes(system?.swapUsed);
  const disk = diskSummary(system?.startupDisk);
  const cardMetrics = [
    { id: 'cpu', name: '整机 CPU', value: cpu },
    { id: 'memory', name: '物理内存', value: memoryAmount, unit: memoryUnit, caption: memoryTotal === '—' ? undefined : `共 ${memoryTotal}` },
    { id: 'disk', name: '启动盘', value: disk.percent, caption: disk.capacity === '—' ? undefined : disk.capacity },
  ];
  const display = overviewOptions(canvas?.config);
  const stacked = Boolean(canvas && display.showAudio && (!display.showDock || (canvas.height ?? 0) >= STACKED_CARD_HEIGHT));
  const showCardTabs = Boolean(canvas && display.showAudio && !stacked);
  const showOverviewContent = !canvas || !showCardTabs || cardTab === 'overview';
  const showAudioContent = Boolean(canvas && display.showAudio && (stacked || cardTab === 'audio'));
  const visibleMetrics = display.metricOrder.filter(id => !display.hiddenMetrics.includes(id))
    .map(id => cardMetrics.find(metric => metric.id === id)!);
  const overviewMetrics = [
    { id: 'cpu', name: '整机 CPU', value: cpu },
    { id: 'memory', name: '物理内存', hint: '已用 / 总容量', value: `${memoryUsed} / ${memoryTotal}` },
    { id: 'pressure', name: '内存压力', value: pressure, tone: pressureTone },
    { id: 'swap', name: '已用交换空间', value: swap },
    { id: 'disk', name: '启动盘', hint: '已用 / 总容量', value: disk.capacity,
      title: known(system?.startupDisk?.availableBytes) ? `可用 ${(system.startupDisk.availableBytes / 1e9).toFixed(1)} GB` : undefined },
  ];
  const resourceStatus = resourcesError || resources?.error ||
    (!native ? '浏览器预览' : !resources?.at ? '等待资源监控采样' :
      `${formatTimestamp(resources.at, 'clock')} 更新${resources.stale ? ' · 采样已过期' : ''}`);

  const dockStatus = desktopError || desktop?.error || dockFeedback ||
    (dockAction ? dockAction === 'moveDock' ? '正在切换屏幕…' : '正在调整停靠位置…' : '') ||
    (dock?.managed ? 'Dock 停靠位置由系统策略管理' : '');
  const dockLocation = dockScreen?.name || (dock?.autoHide ? '自动隐藏' : dock ? '未定位到显示器' : native && !desktop ? '正在读取…' : '—');

  const autoHideControl = <div className="local-auto-hide"><span>自动隐藏 Dock{dock?.autoHideManaged?' · 由系统管理':''}</span>
    <Switch label="自动隐藏 Dock" disabled={!native||controlsDisabled||!dock||dock.autoHideManaged||!!dockAction||!!desktopError} checked={!!dock?.autoHide}
      onChange={autoHide=>void changeDock('setDock',{autoHide})}/></div>;
  const displayMap = desktop?.displays.length ? <DockDisplayMap displays={desktop.displays} current={dockScreen}
    position={dock?.position} destinations={destinations} disabled={switchDisabled} onMove={moveDock} /> : null;
  return <Container className={canvas ? 'fh-local-overview local-overview-card fh-widget-card' : 'fh-root fh-local-overview'} data-stacked={stacked || undefined}>
    <header className="flex flex-wrap items-center justify-between gap-2">
      <Heading>{canvas?.title || '本机概览'}</Heading>
      {canvas ? <Button size="sm" variant="ghost" disabled={!native || controlsDisabled || !resources || !!resourcesError}
        onClick={() => void openResource('openMonitor')}>资源监控 <ArrowUpRightIcon aria-hidden="true"/></Button>
        : <Button size="sm" disabled={!native} onClick={refresh}>刷新</Button>}
    </header>
    {canvas ? <>
      {showCardTabs ? <ToggleGroup<'overview' | 'audio'> className="local-dock-segments fh-segments local-card-tabs" aria-label="本机概览视图"
        value={[cardTab]} onValueChange={([next]) => { if (next) setCardTab(next); }}>
        <Toggle value="overview" className="local-dock-segment">概览</Toggle>
        <Toggle value="audio" className="local-dock-segment">音量</Toggle>
      </ToggleGroup> : null}
      {showOverviewContent ? <>
      {display.showDock && <section aria-label="桌面与 Dock" className="local-overview-card-dock">
        {displayMap ??
          <p className="local-display-placeholder fh-muted" role="status">
            {desktopError || (desktop ? '未发现显示器' : native ? '正在读取显示器…' : '浏览器预览')}
          </p>}
        <div className="local-dock-actions">
          <ToggleGroup<DockPosition> className="local-dock-segments fh-segments" aria-label="停靠位置"
            value={dock ? [dock.position] : []} disabled={positionDisabled}
            onValueChange={([position]) => { if (position) setPosition(position); }}>
            {positions.map(({value, label}) => <Toggle key={value} value={value} className="local-dock-segment">
              <span className="local-dock-segment-icon" data-edge={value} aria-hidden="true" />{label}
            </Toggle>)}
          </ToggleGroup>
          {destinations.length === 1 ? <Button size="sm" className="local-dock-switch-button"
            disabled={switchDisabled} aria-label={`切换屏幕到 ${destinations[0].name}`}
            title={`将 Dock 移到 ${destinations[0].name}`}
            onClick={() => moveDock(destinations[0])}>移到另一屏</Button> :
            destinations.length > 1 ? <span className="fh-muted">点选目标屏幕</span> : null}
        </div>
        {autoHideControl}
        <p className="sr-only" aria-live="polite">Dock 所在屏幕：{dockLocation}</p>
        {!dockScreen && dock ? <p className="fh-muted">Dock {dockLocation}</p> : null}
        {dockStatus || switchHint ? <p className="fh-muted" role="status">{dockStatus || switchHint}</p> : null}
      </section>}
      <section aria-label="整机资源" className="local-overview-card-resources">
        <div className="local-overview-card-metrics" style={{gridTemplateColumns: `repeat(${visibleMetrics.length}, minmax(0, 1fr))`}}>
          {visibleMetrics.map(metric => <div key={metric.id}>
            <Button size="sm" variant="ghost" className="local-overview-metric-value" disabled={historyDisabled}
              aria-label={`查看${metric.name}历史曲线`} aria-describedby={id + "-" + metric.id + "-value"}
              onClick={() => void openResource('history', metric.id)}>
              <span className="local-metric-label">{metric.name}<ArrowUpRightIcon aria-hidden="true" /></span>
              <strong id={id + "-" + metric.id + "-value"}>
                {metric.value}{metric.unit ? <span className="local-metric-unit"> {metric.unit}</span> : null}
              </strong>
              <Trend trends={trends} metric={metric.id}/>
              {metric.caption ? <small>{metric.caption}</small> : null}
            </Button>
          </div>)}
        </div>
        {display.showStatus ? <div className="local-overview-card-footer">
          <span>内存压力 <strong className={pressureTone}>{pressure}</strong></span>
          <Button size="xs" variant="ghost" className="local-swap-history" disabled={historyDisabled}
            aria-label="查看已用交换空间历史曲线" aria-describedby={id + "-swap-value"}
            onClick={() => void openResource('history', 'swap')}>交换 <span id={id + "-swap-value"}>{swap}</span></Button>
          <span role={resourcesError ? 'alert' : undefined}>{resourceStatus}</span>
        </div> : (resourcesError || resources?.error) && <p role="alert">{resourceStatus}</p>}
        {actionError ? <p role="alert">{actionError}</p> : null}
      </section>
      </> : null}
      {showAudioContent ? <AudioOverview audio={audio} error={audioError} compact disabled={!native || controlsDisabled}
        onOpenEvents={() => void overview('open', canvasSource).catch(error => setActionError(errorText(error)))}
        onAction={runAudioAction} /> : null}
    </> : <>
    <div className="local-overview-desktop grid gap-3">
      <section aria-labelledby={id + "-displays"} className="local-overview-section">
        <h2 id={id + "-displays"}>显示器</h2>
        {displayMap}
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
      </section>
      <section aria-labelledby={id + "-dock"} className="local-overview-section">
        <div className="min-w-0">
          <h2 id={id + "-dock"}>桌面与 Dock</h2>
          <p className="local-dock-location" title={dockLocation} aria-live="polite">{dockLocation}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={id + "-dock-position"} className="fh-muted">停靠位置</label>
          <Select id={id + "-dock-position"} label="停靠位置" options={positions} value={dock?.position ?? ''}
            valueLabel={dockAction === 'setDock' ? '切换中…' : undefined} disabled={positionDisabled} onChange={setPosition}/>
        </div>
        {autoHideControl}
        {dockStatus ? <p role="status" className="fh-muted">{dockStatus}</p> : null}
      </section>
    </div>
    <section aria-labelledby={id + "-resources"} className="local-overview-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={id + "-resources"}>整机资源</h2>
        <Button size="sm" variant="ghost" disabled={!native || !resources || !!resourcesError}
          onClick={() => void openResource('openMonitor')}>打开资源监控 <ArrowUpRightIcon aria-hidden="true"/></Button>
      </div>
      <dl className="local-overview-metrics">
        {overviewMetrics.map(metric => <div key={metric.id}>
          <dt>{metric.name}{metric.hint ? <small>{metric.hint}</small> : null}</dt>
          <dd title={metric.title} className={metric.tone}>{metric.value}</dd>
          <Trend trends={trends} metric={metric.id}/>
          {metric.id !== 'pressure' ? <Button size="sm" variant="ghost"
            aria-label={`查看${metric.name}历史曲线`} disabled={historyDisabled}
            onClick={() => void openResource('history', metric.id)}>历史曲线</Button> : null}
        </div>)}
      </dl>
      <p className="fh-muted" role={resourcesError ? 'alert' : undefined}>{resourceStatus}</p>
      {actionError ? <p role="alert">{actionError}</p> : null}
    </section>
    <AudioOverview audio={audio} error={audioError} disabled={!native || controlsDisabled} onAction={runAudioAction} />
    <OverviewEvents events={audio?.events} disabled={!native || controlsDisabled}
      onClear={() => runAudioAction('clearAudioEvents')} />
    </>}
  </Container>;
}
