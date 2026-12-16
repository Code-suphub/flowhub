import { formatTimestamp } from '../shared/time';
import { useState } from 'react';
import { ChevronDownIcon, MoreHorizontalIcon, ShieldCheckIcon } from 'lucide-react';
import { Button, Dialog } from '../shared/ui';
import { ActionMenu } from '../shared/ActionMenu';
import { Select, Switch, type SelectOption } from '../shared/controls';
import { Badge } from '../components/ui/badge';
import { Features, PluginIcon } from './PluginItems';
import { isOfficialSource } from './official';
import { api, type Candidate, type Installed, type Source } from './api';
import { installLabel } from './versions';

type Release = {version:string;publishedAt:string;releaseNotes:string};
type ReleaseHistory = {releases:Release[];bounded:boolean};
type VersionPicker = {value:string;options:SelectOption[];onChange:(value:string)=>void};

function ReleaseDate({value}: {value?:string}) {
  return value && Number.isFinite(Date.parse(value))?<time dateTime={value}>{formatTimestamp(new Date(value), 'date')}</time>:null;
}

function OfficialHistory({id}: {id:string}) {
  const [history,setHistory]=useState<ReleaseHistory>();
  const [loading,setLoading]=useState(false),[error,setError]=useState('');
  async function load(){
    setLoading(true);
    setError('');
    try {setHistory(await api<ReleaseHistory>('releaseHistory',{id}));}
    catch(reason){setError(String(reason));}
    finally {setLoading(false);}
  }
  return <section className="market-detail-section" aria-label="FlowHub 官方发布记录">
    {!history?<Button size="sm" disabled={loading} onClick={()=>void load()}>{loading?'正在读取官方发布记录…':error?'重试读取官方发布记录':'查看官方发布记录'}</Button>:<>
      <h3>FlowHub 官方发布记录</h3>
      {history.releases.length?history.releases.map(release=><details className="market-location" key={release.version}>
        <summary><span>v{release.version} <ReleaseDate value={release.publishedAt}/></span><ChevronDownIcon aria-hidden="true"/></summary>
        <p className="market-release-notes">{release.releaseNotes.trim() || '此版本未提供更新日志。'}</p>
      </details>):<p className="market-meta">未找到此插件适用于本机平台的公开稳定版。</p>}
      {history.bounded?<p className="market-meta">仅检查了最近 500 条官方发布。</p>:null}
    </>}
    {error?<p role="alert" className="market-meta">{error}</p>:null}
  </section>;
}

export function PluginDetails({item,source,installed,installedView,officialHistory,disabled,canManageLocal=false,versionPicker,onClose,onInstall,onManage,onReinstall,onOpen,onToggle,onDirectoryUpdate,onChooseDirectory,onUninstall}: {
  item?:Candidate;source?:Source;installed?:Installed;installedView:boolean;officialHistory:boolean;disabled:boolean;canManageLocal?:boolean;versionPicker?:VersionPicker;
  onClose:()=>void;onInstall:()=>void;onManage:()=>void;onReinstall?:()=>void;
  onOpen?:()=>void;onToggle?:()=>void;onDirectoryUpdate?:()=>void;onChooseDirectory?:()=>void;onUninstall?:()=>void;
}) {
  const manifest=installedView?installed?.manifest:item?.manifest;
  if(!manifest)return null;
  const action=item?installLabel(item,installed):null, same=action==='管理', official=isOfficialSource(source);
  const primaryAction=action==='安装' || action==='更新';
  const target=item?.target==='macos-aarch64'?'macOS · Apple Silicon':item?.target==='macos-x86_64'?'macOS · Intel':item?.target;
  const published=item?.publishedAt;
  const notes=item?.releaseNotes?.trim();
  const sourceName=installedView && installed?.origin?.kind==='directory'?'本地目录':official?'FlowHub 官方':source?.name || (installedView && installed?.origin?.source?'原市场来源已移除':'未知来源');
  return <Dialog title={`${manifest.name}详情`} className="fh-market-dialog market-detail-dialog" busy={false} restoreFocus={false} onClose={onClose} fixedHeight
    footer={<div className="market-detail-actions"><Button onClick={onClose}>返回浏览</Button>{same && onReinstall?<Button disabled={disabled} onClick={onReinstall}>重新安装此版本</Button>:null}{action && !(installedView && same)?<Button variant={primaryAction?'default':'outline'} disabled={!same && disabled} onClick={same?onManage:onInstall}>{same?'管理插件':action==='安装'?'安装插件':action==='更新'?'更新插件':action}</Button>:null}</div>}>
    <div className="market-detail-identity">
      <PluginIcon manifest={manifest}/>
      <div className="market-detail-overview">
        <p className="market-detail-description">{manifest.description || '此插件尚未提供功能介绍。'}</p>
        <Features manifest={manifest}/>
      </div>
      {installed?<Badge variant={installed.enabled?'secondary':'outline'}>{installed.enabled?'已安装 · 已启用':'已安装 · 已停用'}</Badge>:null}
    </div>
    {installed && canManageLocal?<div className="market-detail-manage" role="group" aria-label="本机插件管理">
      <div className="market-detail-manage-state">
        <Switch label={`启用 ${installed.manifest.name}`} disabled={disabled} checked={installed.enabled} onChange={()=>onToggle?.()}/>
        <span className="market-meta">{installed.enabled?'已启用':'已停用'}</span>
      </div>
      <div className="market-detail-manage-actions">
        {installed.enabled && onOpen?<Button size="sm" variant="default" disabled={disabled} onClick={onOpen}>打开插件</Button>:null}
        {onDirectoryUpdate?<Button size="sm" variant="outline" disabled={disabled} onClick={onDirectoryUpdate}>从原目录更新</Button>:null}
        <ActionMenu label={`管理${installed.manifest.name}选项`} icon={<MoreHorizontalIcon/>} disabled={disabled} triggerClassName="market-more-trigger" popupClassName="fh-market-menu" items={[
          ...(onChooseDirectory?[{id:'directory',label:'更换安装目录…',onSelect:onChooseDirectory}]:[]),
          ...(onReinstall?[{id:'reinstall',label:'重新安装此版本',onSelect:onReinstall}]:[]),
          ...(onUninstall?[{id:'uninstall',label:'卸载插件',onSelect:onUninstall}]:[]),
        ]}/>
      </div>
    </div>:null}
    {versionPicker?<div className="market-version-picker">
      <label htmlFor="market-plugin-version">版本与来源</label>
      <Select id="market-plugin-version" label="版本与来源" {...versionPicker}/>
    </div>:null}
    <dl className="market-detail-facts">
      {item && !versionPicker?<div><dt>来源版本</dt><dd>v{item.manifest.version}</dd></div>:null}
      {installed?<div><dt>本机版本</dt><dd>v{installed.manifest.version}</dd></div>:null}
      {target?<div><dt>适用平台</dt><dd>{target}</dd></div>:null}
      {published && Number.isFinite(Date.parse(published))?<div><dt>发布时间</dt><dd><ReleaseDate value={published}/></dd></div>:null}
      <div><dt>插件 ID</dt><dd><code>{manifest.id}</code></dd></div>
      {!versionPicker?<div><dt>来源</dt><dd>{sourceName}</dd></div>:null}
      <div><dt>打开方式</dt><dd>从插件栏打开</dd></div>
    </dl>
    {installed?<details className="market-location">
      <summary>本机信息<ChevronDownIcon aria-hidden="true"/></summary>
      <dl>
        <dt>安装目录</dt><dd><code>{installed.directory}</code></dd>
        <dt>最近加载</dt><dd>{installed.lastLoadedAt?formatTimestamp(new Date(installed.lastLoadedAt)):'暂无记录'}</dd>
      </dl>
    </details>:null}
    <details className="market-current-release" open>
      <summary>更新日志{notes && item?` · v${item.manifest.version}`:''}<ChevronDownIcon aria-hidden="true"/></summary>
      <p className="market-release-notes">{notes || '当前来源未提供更新日志。'}</p>
    </details>
    {officialHistory?<OfficialHistory id={manifest.id}/>:null}
    {source?.location?<details className="market-location"><summary>查看来源地址<ChevronDownIcon aria-hidden="true"/></summary><code>{source.location}</code></details>:null}
    <section className="market-detail-section"><h3><ShieldCheckIcon aria-hidden="true"/>安装与权限</h3><p className="market-meta">{source?.kind==='https'?'下载后由 FlowHub 校验包的签名与完整性。':''}插件将在本机运行独立进程，可访问当前用户文件和网络。</p>{manifest.permissions?.length?<p className="market-meta">清单声明：<code>{manifest.permissions.join('、')}</code></p>:null}</section>
  </Dialog>;
}
