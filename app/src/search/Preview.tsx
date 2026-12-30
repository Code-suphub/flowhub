import { formatTimestamp } from '../shared/time';
import { isComposingKey } from '../shared/shortcuts';
import { Fragment, useEffect, useMemo, useRef, useState, type MouseEventHandler } from 'react';
import { ArrowLeft, ArrowUpRight, Clipboard, FileText, Image, Maximize2, Pin } from 'lucide-react';
import { Button } from '../shared/ui';
import { ResultIcon, waitingForMail } from './Results';
import { actionIdentity } from './ActionPanel';
import { MailCodeHistory, mailReceivedAt, VerificationPreview } from './VerificationPreview';
import { host, type SearchItem, type SearchSnapshot } from './types';
import { isClipboardImage } from './preview-layout';

export const canPreview = (item?: SearchItem) => Boolean(item && ['app', 'page', 'web', 'web-add', 'clipboard', 'memo', 'twofa'].includes(item.type));
export function previewNeighbor(items:SearchItem[], index:number, direction:-1|1) {
  for(let next=index+direction;next>=0 && next<items.length;next+=direction)if(canPreview(items[next]))return next;
  return -1;
}
export function primaryLabel(item?: SearchItem) {
  if (!item) return '打开';
  const tools:Record<string,string>={calculation:'复制结果',timestamp:'复制结果',jwt:'复制结果',json:'复制结果','url-tool':'复制结果',ip:'复制信息',proxy:'复制信息',dns:'查询并复制',cloudflare:'检测',port:'复制详情',network:'执行'};
  if(tools[item.type])return tools[item.type];
  if(item.toolId)return '执行';
  if (item.type === 'clipboard' || item.type === 'memo') return '粘贴';
  if (item.type === 'twofa') return '粘贴验证码';
  if (item.type === 'web-add') return '添加网页';
  if (item.type === 'web') return '打开网页';
  return '打开';
}
function itemTitle(item: SearchItem) {
  if (item.type !== 'clipboard') return String(item.title || item.id || '未命名');
  if (item.kind === 'file') return (item.fileNames || []).join('、') || `${item.fileCount || 0} 个文件`;
  return '文本内容';
}
const typeNames: Record<string, string> = { app: '应用', page: '网页', web: '网页', 'web-add': '网页', clipboard: '剪贴板', memo: '命令备忘', twofa: '验证码' };

function UrlProperties({rows}: {rows:[string,string][]}) {
  const visible = rows.slice(0, 20);
  const fragment = rows.at(-1);
  if (rows.length > visible.length && fragment?.[0] === '片段') visible.push(fragment);
  return <>
    <dl className="preview-properties preview-url-properties" aria-label="网址解析字段">
      {visible.map(([label,value],i) => <Fragment key={i}>
        <dt>{label.length > 100 ? label.slice(0,100) + '…' : label}</dt>
        <dd>{value.length > 500 ? value.slice(0,500) + '…' : value || '—'}</dd>
      </Fragment>)}
    </dl>
    {rows.length > visible.length ? <p className="preview-note">其余 {rows.length - visible.length} 项可在原始网址中查看。</p> : null}
  </>;
}

export function Preview({item, clipboardUrl, splitLayout, index, snapshot, onBack, onAction, onNavigate, onOpenImagePreview}: {item: SearchItem; clipboardUrl?: string; splitLayout: boolean; index: number; snapshot: SearchSnapshot; onBack: () => void; onAction: MouseEventHandler<HTMLElement>; onNavigate:(direction:-1|1)=>void; onOpenImagePreview?: () => void}) {
  const body = useRef<HTMLDivElement>(null);
  const identity = `${item.type}:${item.id ?? item.path ?? item.url ?? ''}`;
  useEffect(() => { if (body.current) body.current.scrollTop = 0; }, [identity]);
  const clipboard = item.type === 'clipboard';
  const parsedUrl = useMemo(() => clipboardUrl ? host.FlowHubUrl?.parse(clipboardUrl) : null, [clipboardUrl]);
  const clipboardImage = isClipboardImage(item);
  const filePreview = clipboardImage && item.kind === 'file';
  const imageId = clipboardImage ? Number(item.id) : NaN;
  const [loadedImage, setLoadedImage] = useState<{id:number;url:string}>();
  const imageUrl = item.imageUrl || (loadedImage?.id === imageId ? loadedImage?.url : undefined);
  useEffect(() => {
    if (!Number.isSafeInteger(imageId) || imageUrl || !host.weborg.loadClipboardAssets) return;
    let active = true;
    // Let the initial thumbnail batch and rapid keyboard selection settle first.
    const timer = setTimeout(async () => {
      const assets = await host.weborg.loadClipboardAssets([imageId], { includeFilePreview: filePreview }).catch(() => undefined);
      const url = assets?.[String(imageId)]?.imageUrl;
      if (active && typeof url === 'string' && url) setLoadedImage({id:imageId,url});
    }, 120);
    return () => { active = false; clearTimeout(timer); };
  }, [imageId, imageUrl, filePreview]);
  // 首次选中剪贴板图片时延迟静默预热大屏预览窗口，避免第一下点击冷启动卡顿。
  useEffect(() => {
    if (!clipboardImage || !host.weborg.warmClipboardImagePreview) return;
    const timer = setTimeout(() => {
      void host.weborg.warmClipboardImagePreview().catch(() => {});
    }, 300);
    return () => clearTimeout(timer);
  }, [clipboardImage]);
  const breadcrumb = item.breadcrumb || (Array.isArray(item.path) ? item.path.map((entry: {title: string}) => entry.title).join(' / ') : item.type !== 'app' && typeof item.path === 'string' ? item.path : '');
  const content = String(item.content || ''), text = content.slice(0, 20000);
  const readonly = document.documentElement.dataset.weborgReadonly === 'true';
  const date = item.lastSeenAt ? new Date(item.lastSeenAt) : null;
  const receivedAt = mailReceivedAt(item);
  const copyLabel = item.type === 'app' ? '复制路径' : clipboard ? item.kind === 'file' ? '复制文件名' : '复制全文' : item.type === 'memo' ? '复制命令' : '复制链接';
  const copyable = ['app', 'page', 'web', 'web-add', 'memo'].includes(item.type) || (clipboard && item.kind !== 'image');
  return <aside id="search-preview" className={clipboardImage ? 'search-preview search-preview--image' : 'search-preview'} aria-label="结果预览" onClick={onAction} onKeyDown={event=>{
    if(event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && !isComposingKey(event.nativeEvent) && ['ArrowUp','ArrowDown'].includes(event.key)) {
      if((event.target as HTMLElement).closest('input,textarea,[contenteditable="true"]'))return;
      event.preventDefault();event.stopPropagation();onNavigate(event.key==='ArrowUp'?-1:1);
    }
  }}>
    <div className="search-preview-toolbar">
      <Button variant="ghost" size="sm" className="preview-back" onClick={onBack}><ArrowLeft data-icon="inline-start"/>返回结果</Button>
      {!clipboardImage ? <span className="preview-type">{typeNames[item.type]}</span> : null}
    </div>
    <div ref={body} className="search-preview-body" tabIndex={0} aria-label="预览内容">
      {clipboardImage ? <div className="preview-image">{imageUrl ? <>
        <img src={imageUrl} alt="剪贴板图片预览" decoding="async" className={onOpenImagePreview ? 'preview-image-zoomable' : undefined} title={onOpenImagePreview ? '点击打开大屏预览（⌘Y）' : undefined} onMouseDown={onOpenImagePreview ? event => event.stopPropagation() : undefined} onClick={onOpenImagePreview ? event => { event.stopPropagation(); onOpenImagePreview(); } : undefined}/>
        {onOpenImagePreview ? <Button type="button" variant="outline" size="sm" className="preview-image-expand" aria-label="大屏预览图片" title="大屏预览（⌘Y）" onMouseDown={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); onOpenImagePreview(); }}><Maximize2 data-icon="inline-start"/>大图</Button> : null}
      </> : <><Image aria-hidden="true"/><p>图片预览暂未载入，仍可粘贴原图。</p></>}</div>
        : <div className="preview-identity"><ResultIcon item={item} snapshot={snapshot}/><div>{clipboard && parsedUrl?.mode !== 'url' ? <p className="preview-eyebrow">{ ({text:`${content.length.toLocaleString()} 字符`, file:'文件记录'}[item.kind as string] || '剪贴板记录')}</p> : null}<h2>{parsedUrl?.mode === 'url' ? '网址解析' : itemTitle(item)}</h2></div></div>}
      {parsedUrl?.mode === 'url' ? <UrlProperties rows={parsedUrl.rows}/> : null}
      {(clipboard && item.kind === 'text') || item.type === 'memo' ? <pre aria-label={parsedUrl?.mode === 'url' ? '原始网址' : undefined} className={`preview-content ${item.type === 'memo' ? 'preview-code' : ''}`}>{text || '空文本'}</pre> : null}
      {content.length > text.length ? <p className="preview-note">内容较长，预览显示前一部分。复制全文可获取完整内容。</p> : null}
      {clipboard && item.note?<div className="preview-clipboard-note"><span>备注</span><p>{item.note}</p></div>:null}
      {item.type === 'app' ? <dl className="preview-properties"><dt>位置</dt><dd>{item.path}</dd>{item.fileName ? <><dt>文件名</dt><dd>{item.fileName}</dd></> : null}</dl> : null}
      {['page', 'web', 'web-add'].includes(item.type) ? <><dl className="preview-properties"><dt>网址</dt><dd>{item.url}</dd>{breadcrumb ? <><dt>目录</dt><dd>{breadcrumb}</dd></> : null}</dl>{item.note ? <p className="preview-note">{item.note}</p> : null}</> : null}
      {item.type === 'memo' && item.description ? <p className="preview-note">{item.description}</p> : null}
      {item.type === 'twofa' ? <>
        <VerificationPreview key={`${item.source ?? 'totp'}:${identity}:${item.mailCodeId ?? ''}`} item={item}/>
        {item.issuer || receivedAt ? <dl className="preview-properties">
          {item.issuer ? <><dt>发行方</dt><dd>{item.issuer}</dd></> : null}
          {receivedAt ? <><dt>收取时间</dt><dd><time dateTime={receivedAt.toISOString()}>{formatTimestamp(receivedAt)}</time></dd></> : null}
        </dl> : null}
        {item.mailAccount ? <MailCodeHistory key={identity} item={item}/> : null}
        <p className="preview-note">{item.credentialsMissing?'邮箱地址已保留。请在验证码插件的“邮件验证码”中更新一次客户端授权码，之后会自动收件。':waitingForMail(item) ? '识别到新邮件验证码后，这里会自动更新。' : '按回车把验证码粘贴回唤出启动器的应用，也可以在操作菜单中选择复制。'}</p>
      </> : null}
      {clipboard ? <dl className="preview-properties">{item.sourceName ? <><dt>来源</dt><dd>{item.sourceName}</dd></> : null}{date && Number.isFinite(date.getTime()) ? <><dt>复制时间</dt><dd>{formatTimestamp(date)}</dd></> : null}<dt>使用次数</dt><dd>{item.copyCount || 1} 次</dd>{item.pinnedAt ? <><dt>状态</dt><dd>已置顶</dd></> : null}{item.kind === 'file' ? <><dt>文件</dt><dd>{(item.fileNames || []).join('\n') || `${item.fileCount || 0} 个文件`}</dd></> : null}</dl> : null}
    </div>
    <div className="search-preview-actions">
      {clipboardImage && onOpenImagePreview ? <Button className="tool-action" variant="outline" size="sm" onClick={event => { event.stopPropagation(); onOpenImagePreview(); }}><Maximize2 data-icon="inline-start"/>大图预览</Button> : null}
      {clipboardUrl && !splitLayout ? <Button className="tool-action" variant="outline" size="sm" disabled={readonly || Boolean(snapshot.state.editingClipboard || snapshot.state.deletingClipboard)} data-result-action="open-link" data-result-key={actionIdentity(item)}><ArrowUpRight data-icon="inline-start"/>打开链接</Button> : null}
      {copyable ? <Button className="tool-action" variant="outline" size="sm" disabled={readonly} data-result-action="copy" data-result-index={index}><Clipboard data-icon="inline-start"/>{copyLabel}</Button> : null}
      {clipboard ? <><Button className="tool-action" variant="ghost" size="sm" disabled={readonly} data-clipboard-action="pin" data-clipboard-id={item.id}><Pin data-icon="inline-start"/>{item.pinnedAt ? '取消置顶' : '置顶'}</Button><Button className="tool-action" variant="ghost" size="sm" disabled={readonly} data-clipboard-action="note" data-clipboard-id={item.id}>{item.note?'编辑备注':'添加备注'}</Button>{item.kind === 'text' ? <Button className="tool-action" variant="ghost" size="sm" disabled={readonly} data-clipboard-action="edit" data-clipboard-id={item.id}><FileText data-icon="inline-start"/>编辑副本</Button> : null}</> : null}
    </div>
  </aside>;
}
