import React,{useCallback,useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Activity,AppWindow,ArrowLeft,ArrowUpRight,ChartNoAxesCombined,ChevronRight,Command,FolderOpen,LayoutGrid,Monitor,Power,RotateCcw,Settings2,SquareTerminal,Workflow} from 'lucide-react';
import {LocalOverview} from '../../../src/surfaces/LocalOverview';
import {AppearancePicker} from '../../../src/shared/Appearance';
import {Button} from '../../../src/shared/ui';
import {Select} from '../../../src/shared/controls';
import {App,Theme} from '@monitor/src/App';
import {Card,Editor} from '@monitor/src/Widget';
import {MetricStrip} from '@monitor/src/MachineHistory';
import {ResourceHistory} from '@monitor/src/ResourceHistory';
import {systemHistoryViews,type SystemHistoryView as Metric} from '@monitor/src/history-model';
import {createSession,history} from '@monitor/studio/session';
import '../../../ui/shared/palette.css';
import '../../../src/styles.css';
import '../../../src/canvas/canvas.css';
import '../../../src/surfaces/styles.css';
import '@monitor/src/styles.css';
import '../../../ui/plugin/hosted.css';
import '../../../ui/shared/canvas-glass.css';
import './design.css';

const designs=[['A','桌面双卡'],['B','趋势工作台'],['C','紧凑控制台']] as const;
const pages=[['home','桌面',LayoutGrid],['overview','本机概览',Monitor],['ranking','应用排行',Activity],['history','历史曲线',ChartNoAxesCombined],['settings','组件设置',Settings2]] as const;
const tools=[['services','后台服务',Workflow],['startup','自启动',Power],['finder','访达扩展',FolderOpen],['scripts','脚本来源',SquareTerminal]] as const;
type Page=typeof pages[number][0];
type Panel=typeof tools[number][0];
type Design=typeof designs[number][0];
type Session=ReturnType<typeof createSession>;
const metricId=(k:Metric)=>systemHistoryViews[k].id;
const scenarios=[{label:'正常采样',value:'normal'},{label:'内存压力',value:'pressure'},{label:'采样过期',value:'stale'},{label:'暂无数据',value:'empty'}];
const displays=[
  {id:1,name:'内置屏幕',builtIn:true,primary:true,dockReachable:true,frame:{x:0,y:245,width:1512,height:982}},
  {id:2,name:'Studio Display',primary:false,dockReachable:true,frame:{x:1580,y:0,width:2048,height:1227}}
];
function newDesktop(){return {displays,separateSpaces:true,dockDisplay:0,dock:{position:'bottom',managed:false,autoHide:false},error:null};}
function Studio(){
  const initial=new URLSearchParams(location.search);
  const [design,setDesign]=useState<Design>(()=>designs.find(d=>d[0]===initial.get('design')?.toUpperCase())?.[0]??'A');
  const [session,setSession]=useState(createSession);
  const [draft,setDraft]=useState(session.config);
  const [page,setPage]=useState<Page>('home');
  const [panel,setPanel]=useState<Panel>();
  const [group,setGroup]=useState<string>();
  const [metric,setMetric]=useState<Metric>('cpu');
  const [scene,setScene]=useState('normal');
  const [notice,notify]=useState('');
  const [revision,bump]=useState(0);
  const [epoch,remount]=useState(0);
  const [back,setBack]=useState<Page>('home');
  const desktop=useRef(newDesktop());
  const nav=useRef<(p:Page,id?:string,panel?:Panel)=>void>(()=>{});
  const jump=(target:Page,id?:string,tool?:Panel)=>{
    if(target==='settings')setDraft(session.config);
    if(page!==target)setBack(page);
    setPanel(tool);setGroup(id);setPage(target);
    remount(x=>x+1);
    window.scrollTo({top:0});
  };
  nav.current=jump;
  function choose(id:Metric){setMetric(id);jump('history');}
  useEffect(()=>{if(!notice)return;const id=setTimeout(()=>notify(''),2400);return()=>clearTimeout(id);},[notice]);
  const request=useCallback(async <T,>(action:string,args:Record<string,unknown>={})=>{
    const d=desktop.current;
    if(action==='resources'){
      const s=session.current();
      return {at:s.at,system:s.system,stale:s.stale,history:true} as T;
    }
    if(action==='desktop')return structuredClone(d) as T;
    if(action==='trends'){
      const points=history(session.current(),metricId('cpu'),2,session.scenario==='empty').points;
      return {system:points,disk:points} as T;
    }
    if(action==='setDock'){
      if(typeof args.position==='string')d.dock.position=args.position;
      if(typeof args.autoHide==='boolean')d.dock.autoHide=args.autoHide;
    }else if(action==='moveDock'){
      d.dockDisplay=d.displays.findIndex(screen=>screen.id===args.displayId);
    }else if(action==='history'){
      setMetric(args.metric as Metric);nav.current('history');
    }else if(action==='openMonitor')nav.current('ranking');
    return null as T;
  },[session]);
  session.notify=notify;
  session.save=()=>bump(x=>x+1);
  session.overview=()=>jump('overview');
  session.close=()=>{if(group)jump(back==='ranking'?'home':back);};
  session.navigate=id=>{
    const item=(Object.keys(systemHistoryViews) as Metric[]).find(k=>metricId(k)===id);
    if(item)choose(item);else jump('ranking',id);
  };
  const context={overviewVisible:true,config:session.config,snapshot:session.status(),canSaveConfig:true};
  const api=session.api;
  function changeDesign(v:Design){
    setDesign(v);document.documentElement.dataset.concept=v;
    window.history.replaceState(null,'','?design='+v);
  }
  useEffect(()=>{document.documentElement.dataset.concept=design;},[design]);
  function scenario(v:string){session.scenario=v as Session['scenario'];setScene(v);remount(x=>x+1);}
  function reset(){setSession(createSession());desktop.current=newDesktop();setScene('normal');setMetric('cpu');jump('home');notify('已恢复模拟数据和组件设置');}
  const overview=(card:boolean)=><LocalOverview key={epoch} request={request} canvas={card?{
    boardId:'studio',cardId:'overview',title:'本机概览',waitForSave:async()=>{}}:undefined}/>;
  const ranking=<App key={epoch} api={api} initialPanel={panel} context={{config:group?{selection:{groupId:group}}:{}}}/>;
  const chart=<div className="review-history"><ResourceHistory key={metric+epoch} groupId={metricId(metric)} api={api}/></div>;
  const widget=<Card key={epoch} api={api} context={page==='settings'?{...context,config:draft,canSaveConfig:false}:context}/>;
  const shortcuts=<div className="studio-shortcuts">{tools.map(([id,title,Icon])=>
    <button key={id} onClick={()=>jump('ranking',undefined,id)}><Icon size={16}/>{title}<ChevronRight size={14}/></button>)}</div>;
  const link=(title:string,p:Page)=><button className="review-link" onClick={()=>jump(p)}>{title}<ArrowUpRight size={14}/></button>;
  const strip=<MetricStrip key={epoch} api={api} select={choose}/>;
  const content=page==='home'?design==='A'?<>
    <div className="pair"><div className="pane overview-pane">{overview(true)}</div><div className="pane ranking-pane" data-fh-glass-card="true">{widget}</div></div>
    {shortcuts}
  </>:design==='B'?<>
    <div className="workbench">
      <div className="work-left"><div className="pane overview-pane">{overview(true)}</div>{shortcuts}</div>
      <div className="pane chart-pane"><MetricStrip key={epoch} api={api} select={setMetric} active={metric}/>{chart}</div>
    </div>
    <section className="pane"><div className="section-heading"><h2>应用排行</h2>{link('独立查看','ranking')}</div>{ranking}</section>
  </>:<>
    <div className="compact-top pane">{strip}</div>
    <div className="console-panes"><div className="pane ranking-pane" data-fh-glass-card="true">{widget}</div>
      <div className="compact-side"><div className="pane overview-pane">{overview(true)}</div>{shortcuts}</div></div>
  </>:page==='overview'?<>
    <div className="pane overview-full">{overview(false)}</div>
    {shortcuts}
  </>:page==='history'?<section className="pane history-full"><MetricStrip key={epoch} api={api} active={metric} select={setMetric}/>{chart}</section>
    :page==='settings'?<section className="pane settings-full">
      <div className="editor-preview"><span>实时预览</span><div className="pane ranking-pane" data-fh-glass-card="true">{widget}</div>
        {design==='B'?<small>切换至 A 或 C 可在桌面查看这张卡片</small>:
          (!draft.summaryLayout||draft.summaryLayout==='auto')&&<small>自动布局会复用桌面已有的整机指标</small>}
      </div>
      <div className="editor-form"><h2>资源监控 · 组件设置</h2><Editor key={epoch} api={api} context={{...context,config:draft}} onDraft={setDraft}/>
        <footer><Button size="sm" onClick={()=>setDraft(createSession().config)}>恢复默认</Button>
        <Button size="sm" onClick={()=>jump('home')}>取消</Button><Button variant="default" size="sm" onClick={()=>{session.config=session.editor();jump('home');notify('已应用到预览卡片');}}>保存</Button></footer>
      </div>
    </section>:<section className="pane monitor-full">{ranking}</section>;
  return <Theme><div className="review" data-design={design} data-page={page} data-version={revision}>
    <header className="review-bar">
      <div className="review-brand"><span><Command size={17}/></span>FlowHub<small>交互预览</small></div>
      <div className="review-choices" role="group" aria-label="切换设计方案">{designs.map(([v,label])=>
        <button key={v} aria-pressed={v===design} onClick={()=>changeDesign(v)}><b>{v}</b>{label}</button>)}</div>
      <div className="review-settings"><AppearancePicker/><button title="重置模拟数据" aria-label="重置模拟数据" onClick={reset}><RotateCcw size={15}/></button></div>
    </header>
    <div className="review-layout">
      <nav className="review-nav" aria-label="浏览页面">
        {pages.map(([p,title,Icon])=><button key={p} aria-current={p===page?'page':undefined} onClick={()=>jump(p)}><Icon size={16}/>{title}</button>)}
      </nav>
      <section className="review-main">
        <header className="review-head">
          {page!=='home'&&<button className="review-back" aria-label="返回桌面" onClick={()=>jump('home')}><ArrowLeft size={17}/></button>}
          <h1>{page==='home'?(design==='B'?'性能与趋势':design==='C'?'快速查看':'我的桌面'):pages.find(p=>p[0]===page)?.[1]}</h1>
          <div className="review-scenario">
            <span className="scenario-dot" data-state={scene}/>
            <Select label="模拟场景" options={scenarios} value={scene} onChange={scenario}/>
          </div>
        </header>
        {content}
        <footer className="review-note"><AppWindow size={14}/>模拟环境 · 所有更改仅在此页生效</footer>
      </section>
    </div>
    {notice&&<div role="status" className="review-toast">{notice}</div>}
  </div></Theme>;
}
createRoot(document.getElementById('studio')!).render(<Studio/>);
