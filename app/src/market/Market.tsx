import { useEffect, useMemo, useRef, useState } from 'react';
import { FolderPlusIcon, ListFilterIcon, MoreHorizontalIcon, RefreshCwIcon, SearchIcon, SlidersHorizontalIcon } from 'lucide-react';
import { Button, Dialog, Input, Tabs } from '../shared/ui';
import { Help, Select } from '../shared/controls';
import { ActionMenu } from '../shared/ActionMenu';
import { Badge } from '../components/ui/badge';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../components/ui/empty';
import { Alert, AlertDescription, AlertTitle } from '../components/ui/alert';
import { CatalogCard, InstalledCard } from './PluginItems';
import { SourceDialog, type SourceState } from './SourceDialog';
import { OfficialCollection } from './OfficialCollection';
import { PluginDetails } from './PluginDetails';
import { connectedOfficial, hasOfficialKey, isOfficialSource, officialSource } from './official';
import { InstallStatus } from './InstallStatus';
import { availableUpdates, compareVersions, installLabel } from './versions';
import { useMarketNavigation } from './useMarketNavigation';
import { api, getInvoke, installCandidate, openPlugin, refreshNavigation, type Candidate, type Installed, type InstallProgress, type Manifest, type Source } from './api';
import './market.css';

type Confirmation = { title:string; detail:string; warning?:string; install?:boolean; action:()=>Promise<void> };
type DetailTarget = {kind:'catalog';key:string;versionKey:string} | {kind:'installed';key:string};
const names = new Intl.Collator('zh-CN');
const candidateKey=(item:Candidate)=>JSON.stringify([item.source,item.manifest.id,item.manifest.version]);
const checkedTimeFormat=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit'});
const checkedDateFormat=new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
function formatCheckedAt(timestamp:number) {
  const checked=new Date(timestamp), now=new Date();
  const sameDay=checked.getFullYear()===now.getFullYear() && checked.getMonth()===now.getMonth() && checked.getDate()===now.getDate();
  return sameDay?checkedTimeFormat.format(checked):checkedDateFormat.format(checked);
}
const capabilities=[{value:'all',label:'全部功能'},{value:'searchable',label:'搜索入口'},{value:'widget',label:'桌面组件'},{value:'statusSurface',label:'状态面板'}] as const;
function MarketEmpty({title,description,children}: {title:string;description:string;children?:React.ReactNode}) {
  return <Empty className="fh-market-empty"><EmptyHeader><EmptyMedia variant="icon"><SearchIcon aria-hidden="true"/></EmptyMedia><EmptyTitle>{title}</EmptyTitle><EmptyDescription>{description}</EmptyDescription></EmptyHeader>{children?<EmptyContent className="flex-row flex-wrap justify-center">{children}</EmptyContent>:null}</Empty>;
}

export type MarketView = 'discover' | 'installed';
type MarketProps = { readOnly?: boolean; section?: { view: MarketView; onChange: (view: MarketView) => void } };

export function Market({ readOnly = false, section }: MarketProps = {}) {
  const available = !readOnly && Boolean(getInvoke());
  const [selectedView,setSelectedView]=useState<MarketView>('discover'), [installed,setInstalled]=useState<Installed[]>([]), [sources,setSources]=useState<Source[]>([]), [found,setFound]=useState<Candidate[]>([]);
  const view = section?.view ?? selectedView;
  const setView = section?.onChange ?? setSelectedView;
  const [query,setQuery]=useState(''), [notice,setNotice]=useState(''), [noticeError,setNoticeError]=useState(false), [operation,setOperation]=useState('');
  const [loaded,setLoaded]=useState(!available), [sourcesOpen,setSourcesOpen]=useState(false), [sourceStates,setSourceStates]=useState<Record<string,SourceState>>({});
  const [confirmation,setConfirmation]=useState<Confirmation|null>(null), [pages,setPages]=useState<Record<string,{key:string;limit:number}>>({});
  const [capability,setCapability]=useState('all'), [sourceFilter,setSourceFilter]=useState('all'), [details,setDetails]=useState<DetailTarget|null>(null);
  const [installedFilter,setInstalledFilter]=useState('all'), [progress,setProgress]=useState<InstallProgress|null>(null), [completed,setCompleted]=useState<{id:string;name:string}|null>(null), [checkedAt,setCheckedAt]=useState<number|null>(null);
  const [discoveryFiltersOpen,setDiscoveryFiltersOpen]=useState(false);
  const root=useRef<HTMLElement>(null), lock=useRef(false), alive=useRef(true), focusAfterInstall=useRef(false);
  const detailOrigin=useRef<{context:string;key:string}|null>(null), manageTarget=useRef<string|null>(null);
  const busy=Boolean(operation), disabled=busy || !available;
  const embedded=Boolean(section) || window.parent!==window;
  const Container = section ? 'section' : 'main';

  async function refresh(notify=true) {
    const [plugins,catalog]=await Promise.all([api<Installed[]>('list'),api<Source[]>('sources')]);
    if(alive.current){setInstalled(plugins);setSources(catalog);setLoaded(true);if(notify)await refreshNavigation();}
    return catalog;
  }
  async function run(action:()=>Promise<unknown>,reload=true,kind='mutation') {
    if(lock.current || !available)return false;
    const origin=document.activeElement as HTMLElement|null;
    lock.current=true;setOperation(kind);setNotice('');setNoticeError(false);setCompleted(null);
    let actionDone=false;
    try {await action();actionDone=true;if(alive.current && reload)await refresh();return true;}
    catch(error){if(alive.current){setNotice(actionDone && reload?`操作已完成，但刷新界面失败：${String(error)}。请重新加载列表。`:String(error));setNoticeError(true);}return false;}
    finally {
      lock.current=false;
      if(alive.current){
        setOperation('');setProgress(null);
        requestAnimationFrame(()=>{
          const installedTarget=focusAfterInstall.current;focusAfterInstall.current=false;
          if(!alive.current || !document.hasFocus())return;
          if(installedTarget && !document.querySelector('[role="dialog"]') && !document.activeElement?.closest('input,textarea,[contenteditable="true"]'))root.current?.querySelector<HTMLElement>('#tab-installed')?.focus();
          else if(origin?.isConnected && document.activeElement===document.body && !origin.matches(':disabled'))origin.focus({preventScroll:true});
        });
      }
    }
  }
  async function scan(list:Source[],force=false) {
    const queue=list.slice();
    const incomplete=new Set<string>();
    const checkedTimes:number[]=[];
    // Read independent sources concurrently, with a small bound. A failed
    // repository cannot hide the successful results from the other sources.
    await Promise.all(Array.from({length:Math.min(3,queue.length)},async()=>{
      while(queue.length && alive.current){
        const source=queue.shift()!;
        setSourceStates(old=>({...old,[source.id]:{...old[source.id],loading:true,error:undefined}}));
        try {
          const result=await api<{plugins:Candidate[];warnings:string[];checkedAt?:number}>('scanSource',force?{id:source.id,force:true}:{id:source.id});
          if(!alive.current)return;
          if(typeof result.checkedAt==='number' && Number.isFinite(result.checkedAt) && result.checkedAt>0)checkedTimes.push(result.checkedAt);
          setFound(old=>[...old.filter(item=>item.source!==source.id),...result.plugins]);
          setSourceStates(old=>({...old,[source.id]:{count:result.plugins.length,warnings:result.warnings}}));
          if(result.warnings.length)incomplete.add(source.id);
        } catch(error) {
          if(!alive.current)return;
          incomplete.add(source.id);
          setFound(old=>old.filter(item=>item.source!==source.id));
          setSourceStates(old=>({...old,[source.id]:{error:String(error)}}));
        }
      }
    }));
    if(alive.current)setCheckedAt(checkedTimes.length?Math.max(...checkedTimes):Date.now());
    return incomplete;
  }
  const initialize=()=>run(async()=>{const catalog=await refresh(false);if(alive.current){setOperation('scan');await scan(catalog);}},false,'load');
  useEffect(()=>{alive.current=true;if(available)void initialize();return()=>{alive.current=false;};},[]);

  function install(manifest:Manifest,action:()=>Promise<unknown>,sourceName?:string) {
    const previous=installed.find(item=>item.manifest.id===manifest.id);
    const relation=previous?compareVersions(manifest.version,previous.manifest.version):null;
    setNotice('');setNoticeError(false);setProgress(null);
    const warning=`将在本机运行插件进程，可访问当前用户文件和网络。${manifest.permissions?.includes('system-service-control')?'该插件可请求安装常驻系统服务。管理员授权后，已核验的采集插件可以读取进程资源、结束所选第三方 root 进程，并暂停或恢复明确确认的第三方后台服务。停止后台服务可能中断连接、同步和服务管理的子进程；不改变永久自启配置。系统核心服务、宿主和采集器自身受保护。更新后可能需重新授权，安装、升级和卸载由 macOS 认证。':manifest.permissions?.includes('system-process-control')?'该插件可请求安装常驻系统进程服务。管理员授权升级后，已核验的采集插件可以结束你确认选择的第三方 root 进程；系统核心进程、宿主和采集器本身继续受保护，不执行任意管理员命令。升级宿主或采集插件后可能需要重新授权。安装、升级和卸载均由 macOS 认证。':manifest.permissions?.includes('system-process-monitor')?'该插件还可请求安装以 root 身份运行的系统级只读采集服务；启用后会读取所有用户进程的 PID、名称、路径、UID、父进程、RSS、内存足迹和 CPU 时间，不读取命令行或环境变量，也不能结束进程。安装和卸载服务时，macOS 会请求管理员认证。':''}仅安装可信来源的插件。${previous?'更新或回退会保留插件数据与启停状态。':''}`;
    const mailAccess=manifest.permissions?.includes('mail-read')?'连接邮箱后，FlowHub 会在后台读取近期新邮件以识别验证码，邮箱授权码保存在仅当前用户可读写的本机凭据文件。':'';
    setConfirmation({title:previous?(relation===0?'重新安装插件':relation===1?'更新插件':relation===-1?'回退插件版本':'更换插件版本'):'安装插件',detail:`${manifest.name} · v${manifest.version}${previous?`（当前已安装 v${previous.manifest.version}）`:''}${sourceName?` · 来源：${sourceName}`:''}`,warning:warning+mailAccess,install:true,action:async()=>{
      setProgress({phase:'preparing'});
      await action();if(!alive.current)return;
      setView('installed');setInstalledFilter('all');setQuery('');setNotice(`${previous?'已更换':'已安装'} ${manifest.name} 至 v${manifest.version}。${previous && !previous.enabled?'插件保持停用，可在列表中启用。':'可从插件栏或下方按钮打开。'}`);setCompleted({id:manifest.id,name:manifest.name});focusAfterInstall.current=true;
    }});
  }
  const installFromCatalog=(item:Candidate)=>install(item.manifest,()=>installCandidate(item.token,value=>{if(alive.current)setProgress(value);}),sources.find(source=>source.id===item.source)?.name);
  const installLocal=(expectedId?:string)=>void run(async()=>{const selected=await api<{manifest:Manifest;directory:string}|null>('choose');if(selected && alive.current){if(expectedId && selected.manifest.id!==expectedId)throw Error('选择的目录属于其他插件，请选择当前插件的新目录。');install(selected.manifest,()=>api('install',{directory:selected.directory}),'本地目录');}},false);
  const updateFromDirectory=(item:Installed)=>void run(async()=>{
    let candidate:Installed;
    try{candidate=await api<Installed>('inspect',{directory:item.directory});}
    catch(error){throw Error(`无法读取原安装目录，请先完成构建；目录已移动时可在管理菜单选择“更换安装目录”。${String(error)}`);}
    if(candidate.manifest.id!==item.manifest.id)throw Error('原目录的插件 ID 已变化，未更新当前插件。');
    const permissions=candidate.manifest.permissions || [];
    const addedPermissions=permissions.some(permission=>!item.manifest.permissions?.includes(permission));
    const downgrade=compareVersions(candidate.manifest.version,item.manifest.version)===-1;
    const payload={id:item.manifest.id,expectedManifest:candidate.manifest,...(addedPermissions?{confirmedPermissions:permissions}:{})};
    const apply=async()=>{try{return await api('reload',payload);}catch(error){await refresh().catch(()=>{});throw error;}};
    if(addedPermissions || downgrade){install(candidate.manifest,apply,'原安装目录');return;}
    await apply();
    if(alive.current){setNotice(`已从原安装目录更新 ${candidate.manifest.name} 至 v${candidate.manifest.version}。${item.enabled?'已重新启动插件。':'插件保持停用。'}`);setCompleted({id:item.manifest.id,name:candidate.manifest.name});}
  });
  const clearSearch=()=>{setQuery('');root.current?.querySelector<HTMLInputElement>('#market-query')?.focus({preventScroll:true});};
  const changeSources=(action:'saveSource'|'removeSource',payload:Record<string,unknown>,message:string)=>run(async()=>{
    const catalog=await api<Source[]>(action,payload);
    if(!alive.current)return;
    // The native source API invalidates every candidate token after a source
    // change. Refresh all sources so no stale install buttons remain usable.
    setSources(catalog);setFound([]);setDetails(null);setSourceStates({});setOperation('scan');await scan(catalog,true);setNotice(message);
  },false);
  const connectOfficial=()=>void run(async()=>{
    // Re-read before adding: another window may have changed the source list.
    let catalog=await api<Source[]>('sources');
    let officialIncomplete=false;
    setFound([]);setDetails(null);setSourceStates({});
    try {
      const existing=catalog.filter(source=>source.kind==='https' && source.location===officialSource.location);
      if(existing.some(source=>!hasOfficialKey(source.key)))throw Error('官方库地址已有不同公钥，请在来源设置中检查。');
      if(!connectedOfficial(catalog))catalog=await api<Source[]>('saveSource',{...officialSource});
    } finally {
      // Any successful save invalidates ALL tokens, including custom sources.
      // Recover from partial writes before unlocking install actions.
      if(alive.current){
        catalog=await api<Source[]>('sources');
        setSources(catalog);
        setOperation('scan');
        const incomplete=await scan(catalog,true);
        officialIncomplete=catalog.some(source=>source.location===officialSource.location && incomplete.has(source.id));
      }
    }
    if(alive.current)setNotice(officialIncomplete?'官方库已添加，本次检查未完成。可在来源设置查看原因并重试。':'官方库已连接。');
  },false,'connect');
  const sourcesById=useMemo(()=>new Map(sources.map(source=>[source.id,source])),[sources]);
  const installedById=useMemo(()=>new Map(installed.map(plugin=>[plugin.manifest.id,plugin])),[installed]);
  const catalogIndex=useMemo(()=>{
    const rank=new Map(sources.map((source,index)=>[source.id,index]));
    const aggregate=(id:string)=>sourcesById.get(id)?.location===officialSource.location && isOfficialSource(sourcesById.get(id));
    return [...found].sort((a,b)=>Number(aggregate(b.source))-Number(aggregate(a.source)) || (rank.get(a.source)??0)-(rank.get(b.source)??0) || names.compare(a.manifest.name,b.manifest.name) || names.compare(a.manifest.id,b.manifest.id) || (compareVersions(b.manifest.version,a.manifest.version) ?? 0))
      .map(item=>({item,text:[item.manifest.name,item.manifest.id,item.manifest.description,sourcesById.get(item.source)?.name].join(' ').toLocaleLowerCase()}));
  },[found,sources,sourcesById]);
  const installedIndex=useMemo(()=>installed.map(item=>({item,text:[item.manifest.name,item.manifest.id,item.manifest.description].join(' ').toLocaleLowerCase()})),[installed]);
  const needle=query.trim().toLocaleLowerCase();
  const selectedSource=sources.some(source=>source.id===sourceFilter)?sourceFilter:'all';
  const groups=useMemo(()=>{
    const byId=new Map<string,Map<string,(typeof catalogIndex)[number]>>();
    for(const entry of catalogIndex){
      const {item}=entry;
      if(selectedSource!=='all' && item.source!==selectedSource)continue;
      const key=candidateKey(item);
      const versions=byId.get(item.manifest.id) ?? new Map();
      if(!versions.has(key))versions.set(key,entry);
      byId.set(item.manifest.id,versions);
    }
    return byId;
  },[catalogIndex,selectedSource]);
  const catalogGroups=Array.from(groups,([id,versions])=>{
    const entries=Array.from(versions.values());
    const matching=entries.find(({item,text})=>text.includes(needle) && (capability==='all' || Boolean(item.manifest[capability as keyof Manifest])));
    return matching?{id,item:matching.item,entries}:null;
  }).filter(group=>group!==null);
  const updates=useMemo(()=>{
    const result=new Map<string,Candidate>();
    for(const item of installed){
      if(item.origin?.kind==='directory')continue;
      const candidates=catalogIndex.map(entry=>entry.item).filter(candidate=>!item.origin?.source || candidate.source===item.origin.source);
      const update=availableUpdates([item],candidates).get(item.manifest.id);if(update)result.set(item.manifest.id,update);
    }
    return result;
  },[installed,catalogIndex]);
  const plugins=installedIndex.filter(({item,text})=>text.includes(needle) && (
    installedFilter==='updates'?updates.has(item.manifest.id):installedFilter!=='enabled' || item.enabled
  )).map(entry=>entry.item);
  const issues=sources.filter(source=>sourceStates[source.id]?.error || sourceStates[source.id]?.warnings?.length);
  const checking=sources.filter(source=>sourceStates[source.id]?.loading);
  const checkLabel=checking.length===1?`正在检查 ${checking[0].name}…`:'正在检查插件来源…';
  const items=view==='discover'?catalogGroups:plugins, pageKey=JSON.stringify([view,query,view==='discover'?selectedSource:null,view==='discover'?capability:installedFilter]), limit=pages[view]?.key===pageKey?pages[view].limit:24;
  const reveal=(limit:number)=>setPages(old=>({...old,[view]:{key:pageKey,limit}}));
  const navigation=useMarketNavigation({view,context:pageKey,keys:view==='discover'?catalogGroups.map(group=>group.id):plugins.map(item=>item.manifest.id),limit,onReveal:reveal});
  const noResults=loaded && !items.length, searched=Boolean(query.trim()), filtered=capability!=='all' || selectedSource!=='all';
  const noFilterMatches=searched || (view==='discover'?filtered:installedFilter==='enabled');
  const hasOfficial=connectedOfficial(sources);
  const localDetail=details?.kind==='installed'?installedById.get(details.key):undefined;
  const detailSourceId=localDetail?.origin?.source;
  const detailVersions=details?.kind==='catalog'?groups.get(details.key):undefined;
  // A package installed locally can share an ID with unrelated catalog records.
  // Only use matching installation provenance for the installed detail's catalog metadata.
  const detailItem=details?.kind==='catalog'?detailVersions?.get(details.versionKey)?.item:
    localDetail && detailSourceId ? updates.get(localDetail.manifest.id) ??
      found.find(item=>item.source===detailSourceId && item.manifest.id===localDetail.manifest.id && item.manifest.version===localDetail.manifest.version):undefined;
  const detailSource=sourcesById.get(detailItem?.source ?? detailSourceId ?? '');
  const versionPicker=details?.kind==='catalog' && detailVersions && detailVersions.size>1?{
    value:details.versionKey,
    options:Array.from(detailVersions,([value,{item}])=>({value,label:`v${item.manifest.version} · ${sourcesById.get(item.source)?.name || '未知来源'}`})),
    onChange:(versionKey:string)=>{if(detailVersions.has(versionKey))setDetails({...details,versionKey});},
  }:undefined;
  const showDetails=(target:DetailTarget)=>{detailOrigin.current={context:pageKey,key:target.key};setDetails(target);};
  useEffect(()=>{
    if(details && !detailItem && !localDetail)setDetails(null);
    if(!details && !confirmation && detailOrigin.current){const origin=detailOrigin.current;detailOrigin.current=null;navigation.restore(origin);}
  },[details,detailItem,localDetail,confirmation]);
  useEffect(()=>{if(view==='installed' && manageTarget.current){const index=plugins.findIndex(item=>item.manifest.id===manageTarget.current);if(index>=0){manageTarget.current=null;navigation.focusAt(index,false);}}},[view,query,plugins.map(item=>item.manifest.id).join('\0')]);
  const manage=(manifest:Manifest)=>{manageTarget.current=manifest.id;setDetails(null);setView('installed');setInstalledFilter('all');setQuery(manifest.name);};
  const keyboardDescription = '↓ 进入结果，方向键浏览，Enter 查看详情，Esc 返回搜索。Tab 访问当前插件操作，Home／End 跳到当前页首尾，Page Up／Down 翻页。';
  const compact=Boolean(section), compactDiscovery=compact && view==='discover';
  const compactSources=compact && (view==='installed' || found.length>0);
  const refreshLabel=operation==='scan'?'刷新中…':view==='installed'?(sources.length?'检查更新':'连接官方库'):'刷新插件';
  const toolbarActions = <div className="market-toolbar-actions">
    {compactDiscovery && available?<Button size="sm" onClick={()=>{clearSearch();setView('installed');}}>已安装 ({installed.length})</Button>:null}
    <Button size="sm" disabled={!loaded} aria-label={compactSources && issues.length?`来源设置，${issues.length} 个来源需要处理`:undefined} onClick={()=>setSourcesOpen(true)}>
      <SlidersHorizontalIcon data-icon="inline-start" aria-hidden="true"/>来源设置
      {compactSources && issues.length?<span className="market-source-warning" aria-hidden="true" title={`${issues.length} 个来源需要处理`}>{issues.length}</span>:null}
    </Button>
    {available?<ActionMenu label="插件市场更多操作" icon={<MoreHorizontalIcon/>} disabled={busy} triggerClassName={compact?'market-more-trigger':undefined} popupClassName="fh-market-menu" items={[
      ...(compactSources && !hasOfficial?[{id:'official',label:'连接官方库',onSelect:connectOfficial}]:[]),
      {id:'local',label:'安装本地插件',onSelect:installLocal}
    ]}/>:null}
  </div>;
  return <Container ref={root} className={`fh-root fh-market${embedded?' fh-market-embedded':''}${compact?' fh-market-inline fh-market-compact':''}`} aria-busy={busy && operation!=='scan'} aria-label={section ? '插件市场' : undefined}>
    {!embedded?<header className="fh-market-toolbar"><div className="market-heading"><h1>插件市场</h1>{!available?<Badge variant="outline">只读预览</Badge>:null}</div>{toolbarActions}</header>:null}
    <div className="market-navigation">{section ? null : <Tabs items={[{id:'discover',label:'发现'},{id:'installed',label:`已安装 (${installed.length})`}]} value={view} onChange={id=>setView(id==='installed'?'installed':'discover')} label="插件市场"/>}
      <div className="market-search"><label className="sr-only" htmlFor="market-query">搜索插件</label><SearchIcon aria-hidden="true"/><Input id="market-query" type="search" aria-label="搜索插件" aria-describedby="market-browse-hint" placeholder={view==='discover'?'搜索插件':'搜索已安装插件'} value={query} onChange={e=>setQuery(e.target.value)} onKeyDown={navigation.searchKeyDown}/></div>
      {section && !available?<Badge variant="outline">只读预览</Badge>:null}
      {embedded?toolbarActions:null}
    </div>
    {notice?<Alert role={noticeError?'alert':'status'} variant={noticeError?'destructive':'default'}><AlertTitle>{noticeError?'操作未完成':'操作完成'}</AlertTitle><AlertDescription>{notice}{completed && installedById.get(completed.id)?.enabled?<Button size="sm" onClick={()=>void run(()=>openPlugin(completed.id),false)}>打开 {completed.name}</Button>:null}{noticeError && !confirmation?<Button size="sm" onClick={()=>void initialize()}>重新加载列表</Button>:null}</AlertDescription></Alert>:null}
    {issues.length && !compactSources?<Alert variant="warning" role="status" className="market-source-issues">
      <AlertTitle>{issues.length} 个来源需要处理</AlertTitle>
      <Button size="sm" variant="ghost" onClick={()=>setSourcesOpen(true)}>查看来源问题</Button>
    </Alert>:null}
    <section className="fh-market-panel" id={`panel-${view}`} role={section?undefined:'tabpanel'} aria-labelledby={section?undefined:`tab-${view}`}>
      {view==='discover' && loaded && !hasOfficial && !compactSources && !searched && !filtered?<OfficialCollection available={available} disabled={disabled} onConnect={connectOfficial}/>:null}
      <div className="market-subbar">
        {compactDiscovery && sources.length?<Button size="sm" variant="outline" className="market-filter-toggle" aria-expanded={discoveryFiltersOpen} aria-controls="market-discovery-filters" onClick={()=>setDiscoveryFiltersOpen(!discoveryFiltersOpen)}><ListFilterIcon data-icon="inline-start" aria-hidden="true"/>{filtered?'筛选已生效':'筛选'}</Button>:null}
        {!compactDiscovery && view==='discover' && sources.length?discoveryFilters():null}
        {view==='installed'?<div className="market-filters"><Select label="安装状态筛选" value={installedFilter} options={[{value:'all',label:'全部已安装'},{value:'enabled',label:'仅显示已启用'},{value:'updates',label:`可更新 (${updates.size})`}]} onChange={setInstalledFilter}/>{checkedAt?<p className="market-meta">{issues.length?'部分来源未完成检查':'最近检查'} · {formatCheckedAt(checkedAt)}</p>:null}</div>:null}
        <div className="market-results-heading">
          <p className="market-meta" role={busy?'status':undefined}>{!loaded?'正在读取插件…':operation==='scan'?checkLabel:view==='discover'?`${catalogGroups.length} 个插件 · ${sources.length} 个来源`:`${plugins.length} 个插件 · ${plugins.filter(item=>item.enabled).length} 个已启用${updates.size?` · ${updates.size} 个可更新`:''}`}</p>
          {available && loaded && (sources.length || view==='installed')?<Button size={compactDiscovery?'icon-sm':'sm'} variant={compact?'outline':'ghost'} aria-label={compactDiscovery?refreshLabel:undefined} title={compactDiscovery?refreshLabel:'每 24 小时自动检查线上来源，点击立即检查更新'} disabled={disabled} onClick={()=>sources.length?void run(()=>scan(sources,true),false,'scan'):connectOfficial()}><RefreshCwIcon data-icon="inline-start" aria-hidden="true" className={operation==='scan'?'motion-safe:animate-spin':undefined}/>{compactDiscovery?null:refreshLabel}</Button>:null}
          {items.length && !compact?<Help label="插件列表键盘操作" align="end">{keyboardDescription}</Help>:null}
        </div>
      </div>
      {compactDiscovery && sources.length?<div id="market-discovery-filters" hidden={!discoveryFiltersOpen}>{discoveryFilters()}</div>:null}
      {!loaded && !busy?<MarketEmpty title="插件列表暂不可用" description="请重新加载后再试。"><Button onClick={()=>void initialize()}>重新加载</Button></MarketEmpty>:null}
      {!loaded && busy?<MarketEmpty title="正在读取插件…" description="稍后即可浏览和管理插件。"/>:null}
      <p id="market-browse-hint" className="sr-only">{keyboardDescription}</p>
      {view==='discover'?<div ref={navigation.list} onBlurCapture={navigation.blur} className="market-catalog-grid">{catalogGroups.slice(0,limit).map(({id,item,entries})=>{
        const registered=installedById.get(id);
        const current=registered && entries.find(({item})=>item.manifest.version===registered.manifest.version &&
          (registered.origin?.source?item.source===registered.origin.source:sourcesById.get(item.source)?.kind==='local'));
        const updateCandidate=registered?entries.map(entry=>entry.item).filter(candidate=>installLabel(candidate,registered)==='更新')
          .sort((a,b)=>compareVersions(b.manifest.version,a.manifest.version) ?? 0)[0]:undefined;
        const openDetails=()=>showDetails({kind:'catalog',key:id,versionKey:candidateKey(updateCandidate ?? current?.item ?? item)});
        const officialVersion=entries.find(({item})=>isOfficialSource(sourcesById.get(item.source)))?.item.manifest.version;
        const localVersion=entries.find(({item})=>sourcesById.get(item.source)?.kind==='local')?.item.manifest.version;
        const versionChoices=entries.some(({item})=>registered?item.manifest.version!==registered.manifest.version:item.manifest.version!==entries[0].item.manifest.version);
        return <CatalogCard key={id} compact={compactDiscovery} navigation={navigation.item(id,openDetails)} item={item} sourceName={sourcesById.get(item.source)?.name || '未知来源'} official={isOfficialSource(sourcesById.get(item.source))} officialVersion={officialVersion} localVersion={localVersion} multiple={versionChoices} installed={registered} updateCandidate={updateCandidate} disabled={disabled} onDetails={openDetails} onInstall={()=>installFromCatalog(item)} onUpdate={updateCandidate?()=>installFromCatalog(updateCandidate):undefined} onManage={()=>manage(item.manifest)}/>;
      })}</div>:<div ref={navigation.list} onBlurCapture={navigation.blur} className="market-catalog-grid market-installed-list">{plugins.slice(0,limit).map(item=>{
        const key=item.manifest.id, update=updates.get(key), openDetails=()=>showDetails({kind:'installed',key});
        const directoryUpdate=item.origin?.kind==='directory' || (!item.origin && !update);
        return <InstalledCard key={key} navigation={navigation.item(key,openDetails)} item={item} update={update} canUpdate={directoryUpdate || Boolean(update)} disabled={disabled} onOpen={()=>void run(()=>openPlugin(key),false)} onDetails={openDetails} onUpdate={()=>{if(directoryUpdate)updateFromDirectory(item);else if(update)installFromCatalog(update);}} onToggle={()=>void run(async()=>{await api('enable',{id:key,enabled:!item.enabled});setNotice(item.enabled?`已停用 ${item.manifest.name}`:`已启用 ${item.manifest.name}`);})} onChooseDirectory={()=>installLocal(key)} onUninstall={()=>{setNotice('');setNoticeError(false);setConfirmation({title:'卸载插件',detail:`确认卸载 ${item.manifest.name}？将停止插件进程并移除入口，插件配置与历史数据保留。`,action:async()=>{await api('uninstall',{id:key});setNotice(`已卸载 ${item.manifest.name}，配置与历史数据保留。`);}});}}/>;
      })}</div>}
      {noResults ? operation==='scan' && view==='discover'?<MarketEmpty title="正在查找插件…" description="正在读取已配置的插件来源。"/>:noFilterMatches?<MarketEmpty title="没有匹配的插件" description="试试其他关键词，或放宽筛选条件。"><Button size="sm" onClick={()=>{setCapability('all');setSourceFilter('all');setInstalledFilter('all');clearSearch();}}>清除搜索与筛选</Button></MarketEmpty>:view==='installed' && installedFilter==='updates'?<MarketEmpty title={busy?'正在检查更新…':issues.length?'部分来源未完成检查':'暂无可用更新'} description={issues.length?'修复来源问题后重试，当前检查尚不完整。':'仅比较已连接来源中适用于当前设备的版本。'}><Button size="sm" onClick={()=>setInstalledFilter('all')}>查看全部已安装</Button></MarketEmpty>:view==='installed'?<MarketEmpty title="尚未安装插件" description="在发现中选择需要的插件，安装后会显示在这里。"><Button size="sm" onClick={()=>setView('discover')}>发现插件</Button></MarketEmpty>:!sources.length?<div className="market-custom-source"><p className="market-meta">{available?'已有其他插件库或本地开发插件？':'在桌面 App 中连接插件库后，即可浏览和安装。'}</p>{available?<><Button size="sm" onClick={()=>setSourcesOpen(true)}>添加来源</Button><Button size="sm" variant="ghost" onClick={()=>installLocal()}><FolderPlusIcon data-icon="inline-start"/>安装本地插件</Button></>:null}</div>:<MarketEmpty title={issues.length?'暂时没有可用插件':'来源中暂无可安装插件'} description={issues.length?'查看来源问题，处理后可以重新刷新。':'检查来源是否包含适用于当前设备的插件。'}><Button size="sm" onClick={()=>setSourcesOpen(true)}>检查来源</Button></MarketEmpty>:null}
      {items.length>limit?<div className="market-more-results"><span className="market-meta">已显示 {limit} / {items.length}</span><Button size="sm" onClick={()=>navigation.focusAt(limit)}>显示更多</Button></div>:null}
    </section>
    {details && (localDetail || detailItem)?(()=>{
      const detailsInstalled=localDetail ?? (detailItem && installedById.get(detailItem.manifest.id));
      const detailUpdate=detailsInstalled?updates.get(detailsInstalled.manifest.id):undefined;
      const detailDirectoryUpdate=Boolean(detailsInstalled && (detailsInstalled.origin?.kind==='directory' || (!detailsInstalled.origin && !detailUpdate)));
      return <PluginDetails key={`${details.kind}:${details.key}`} item={detailItem} source={detailSource} versionPicker={versionPicker}
        installed={detailsInstalled} installedView={details.kind==='installed'}
        officialHistory={available && Boolean(detailsInstalled && (!detailSourceId || isOfficialSource(detailSource)))}
        canManageLocal={available && Boolean(detailsInstalled)}
        disabled={disabled} onClose={()=>setDetails(null)} onManage={()=>{if(detailItem)manage(detailItem.manifest);}}
        onReinstall={(compactDiscovery || versionPicker) && detailItem?()=>{setDetails(null);installFromCatalog(detailItem);}:undefined}
        onOpen={detailsInstalled?.enabled?()=>{setDetails(null);void run(()=>openPlugin(detailsInstalled.manifest.id),false);}:undefined}
        onToggle={detailsInstalled?()=>void run(async()=>{await api('enable',{id:detailsInstalled.manifest.id,enabled:!detailsInstalled.enabled});setNotice(detailsInstalled.enabled?`已停用 ${detailsInstalled.manifest.name}`:`已启用 ${detailsInstalled.manifest.name}`);}):undefined}
        onDirectoryUpdate={detailsInstalled && detailDirectoryUpdate?()=>{setDetails(null);updateFromDirectory(detailsInstalled);}:undefined}
        onChooseDirectory={detailsInstalled?()=>{setDetails(null);installLocal(detailsInstalled.manifest.id);}:undefined}
        onUninstall={detailsInstalled?()=>{setDetails(null);setNotice('');setNoticeError(false);setConfirmation({title:'卸载插件',detail:`确认卸载 ${detailsInstalled.manifest.name}？将停止插件进程并移除入口，插件配置与历史数据保留。`,action:async()=>{await api('uninstall',{id:detailsInstalled.manifest.id});setNotice(`已卸载 ${detailsInstalled.manifest.name}，配置与历史数据保留。`);}});}:undefined}
        onInstall={()=>{if(detailItem){setDetails(null);installFromCatalog(detailItem);}}}/>;
    })():null}
    {sourcesOpen?<SourceDialog sources={sources} states={sourceStates} available={available} busy={busy} locking={busy && operation!=='scan'} error={noticeError?notice:''} onClose={()=>setSourcesOpen(false)} onScan={source=>void run(()=>scan([source],true),false,'scan')} onSave={source=>changeSources('saveSource',{...source},'来源已保存，插件列表已刷新。')} onRemove={source=>changeSources('removeSource',{id:source.id},'来源已移除，已安装插件保留。')} onChoose={async()=>{let selected:string|null=null;await run(async()=>{selected=await api<string|null>('chooseSource');},false);return selected;}}/>:null}
    {confirmation?<Dialog className="fh-market-dialog" notice={noticeError?notice:undefined} title={confirmation.title} busy={busy} onClose={()=>setConfirmation(null)}><p>{confirmation.detail}</p>{confirmation.warning?<Alert variant="warning"><AlertTitle>运行权限提醒</AlertTitle><AlertDescription>{confirmation.warning}</AlertDescription></Alert>:null}{progress?<InstallStatus progress={progress}/>:null}<div className="flex flex-wrap justify-end gap-2 mt-4">{noticeError && confirmation.install?<Button disabled={busy} onClick={()=>void run(async()=>{const catalog=await refresh(false);await scan(catalog,true);setConfirmation(null);setNotice('目录已重新读取，请再次核对插件版本后安装。');},false,'scan')}>刷新目录</Button>:null}<Button data-fh-cancel disabled={busy} onClick={()=>setConfirmation(null)}>取消</Button><Button variant={confirmation.install?'default':'destructive'} disabled={busy} onClick={()=>void run(async()=>{await confirmation.action();if(alive.current)setConfirmation(null);})}>{busy && confirmation.install?'正在安装…':noticeError && confirmation.install?'重试安装':'确认'}</Button></div></Dialog>:null}
  </Container>;

  function discoveryFilters() {
    return <div className="market-filters"><Select label="按功能筛选" value={capability} options={capabilities} onChange={setCapability}/><Select label="按来源筛选" value={selectedSource} options={[{value:'all',label:'全部来源'},...sources.map(source=>({value:source.id,label:source.name}))]} onChange={setSourceFilter}/>{filtered?<Button variant="ghost" size="sm" onClick={()=>{setCapability('all');setSourceFilter('all');}}>重置筛选</Button>:null}</div>;
  }
}
