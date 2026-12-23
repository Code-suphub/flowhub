import { useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLinkIcon, LocateIcon, PencilIcon } from 'lucide-react';
import { Button, Dialog, Input } from '../shared/ui';
import { Checkbox } from '../components/ui/checkbox';
import { Badge } from '../components/ui/badge';
import { Progress } from '../components/ui/progress';
import { Field, FieldGroup, FieldLabel } from '../components/ui/field';
import { call, host, readonly } from './api';
import { entries, findNewlyEmptyDirectories, removeNodes, removeWebUrls, type WebNode } from './model';

/** 探测结果状态类型。 */
export type ProbeStatus = 'ok' | 'dead' | 'warning' | 'skipped';

/** 单个网页的探测结果。 */
export interface ProbeResult {
  id: string;
  url: string;
  status: ProbeStatus;
  httpStatus?: number | null;
  reason: string;
}

/** 实时探测进度载荷。 */
export interface ProbeProgress {
  runId?: string | null;
  completed: number;
  total: number;
  ok: number;
  dead: number;
  warning: number;
  skipped: number;
  currentUrl: string;
}

const DEFAULT_CONCURRENCY = 8;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 32;
const CONCURRENCY_KEY = 'flowhub:web-probe-concurrency';

function loadConcurrency(): number {
  try {
    const raw = Number(localStorage.getItem(CONCURRENCY_KEY));
    if (Number.isFinite(raw)) return Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, Math.round(raw)));
  } catch { /* ignore storage errors */ }
  return DEFAULT_CONCURRENCY;
}

function saveConcurrency(value: number) {
  try { localStorage.setItem(CONCURRENCY_KEY, String(value)); } catch { /* ignore storage errors */ }
}

function nodePath(all: ReturnType<typeof entries>, id: string): string {
  const byId = new Map(all.map(entry => [entry.node.id, entry]));
  const parts: string[] = [];
  let current = byId.get(id)?.parent;
  while (current) {
    parts.unshift(current.title || current.id);
    current = byId.get(current.id)?.parent || null;
  }
  return parts.length ? parts.join(' / ') : '根目录';
}

function nodeFullPath(all: ReturnType<typeof entries>, id: string): string {
  const byId = new Map(all.map(entry => [entry.node.id, entry]));
  const parts: string[] = [];
  let entry = byId.get(id);
  while (entry) {
    parts.unshift(entry.node.title || entry.node.id);
    entry = entry.parent ? byId.get(entry.parent.id) : undefined;
  }
  return parts.join(' / ');
}

type Phase = 'config' | 'probing' | 'result' | 'emptyDirs';

/** 网页链接探测与失效清理弹窗（含实时进度、分组全选、打开/定位与空目录二次确认）。 */
export function WebProbeDialog({
  nodes,
  locked,
  onClose,
  onApplyNodes,
  onLocateNode,
  onUpdateNode,
}: {
  nodes: WebNode[];
  locked: boolean;
  onClose: () => void;
  onApplyNodes: (next: WebNode[]) => void;
  onLocateNode?: (id: string) => void;
  onUpdateNode?: (id: string, patch: { title: string; url: string }) => void;
}) {
  const preview = readonly();
  const [phase, setPhase] = useState<Phase>('config');
  const [concurrency, setConcurrency] = useState<number>(loadConcurrency);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<ProbeProgress | null>(null);
  const [results, setResults] = useState<ProbeResult[]>([]);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [emptyDirs, setEmptyDirs] = useState<WebNode[]>([]);
  const [emptyChecked, setEmptyChecked] = useState<Set<string>>(() => new Set());
  const [afterNodes, setAfterNodes] = useState<WebNode[] | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editUrl, setEditUrl] = useState('');
  const [fixedIds, setFixedIds] = useState<Set<string>>(() => new Set());
  const runIdRef = useRef(0);
  const activeRunKeyRef = useRef('');

  const all = useMemo(() => entries(nodes), [nodes]);
  const byId = useMemo(() => new Map(all.map(entry => [entry.node.id, entry])), [all]);
  const targets = useMemo(
    () => all.filter(entry => Boolean(entry.node.url?.trim())).map(entry => ({ id: entry.node.id, url: entry.node.url!.trim() })),
    [all],
  );

  useEffect(() => {
    const subscribe = host().weborg?.onWebProbeProgress;
    if (!subscribe) return;
    return subscribe((payload: ProbeProgress) => {
      if (!payload || !activeRunKeyRef.current) return;
      if (payload.runId && payload.runId !== activeRunKeyRef.current) return;
      setProgress(payload);
    });
  }, []);

  useEffect(() => () => {
    runIdRef.current += 1;
    activeRunKeyRef.current = '';
  }, []);

  async function startProbe() {
    if (preview) {
      setError('浏览器预览不支持网络探测，请在 FlowHub App 中使用。');
      return;
    }
    const clamped = Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, Math.round(concurrency) || DEFAULT_CONCURRENCY));
    setConcurrency(clamped);
    saveConcurrency(clamped);
    setError('');
    const runKey = `probe-${Date.now()}-${runIdRef.current + 1}`;
    const runId = ++runIdRef.current;
    activeRunKeyRef.current = runKey;
    setProgress({
      runId: runKey,
      completed: 0,
      total: targets.length,
      ok: 0,
      dead: 0,
      warning: 0,
      skipped: 0,
      currentUrl: '',
    });
    setPhase('probing');
    try {
      const response = await call<ProbeResult[]>('probeWebLinks', targets, clamped, runKey);
      if (runId !== runIdRef.current) return;
      activeRunKeyRef.current = '';
      const list = Array.isArray(response) ? response : [];
      setResults(list);
      setCheckedIds(new Set(list.filter(item => item.status === 'dead').map(item => item.id)));
      setPhase('result');
    } catch (err) {
      if (runId !== runIdRef.current) return;
      activeRunKeyRef.current = '';
      setError(err instanceof Error ? err.message : String(err));
      setPhase('config');
    }
  }

  function cancelProbe() {
    runIdRef.current += 1;
    activeRunKeyRef.current = '';
    onClose();
  }

  const dead = useMemo(() => results.filter(item => item.status === 'dead'), [results]);
  const warning = useMemo(() => results.filter(item => item.status === 'warning'), [results]);
  const okCount = useMemo(() => results.filter(item => item.status === 'ok').length, [results]);
  const skippedCount = useMemo(() => results.filter(item => item.status === 'skipped').length, [results]);
  const selectable = useMemo(() => [...dead, ...warning], [dead, warning]);

  function toggleChecked(id: string) {
    setCheckedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function setGroupChecked(items: ProbeResult[], checked: boolean) {
    setCheckedIds(prev => {
      const next = new Set(prev);
      for (const item of items) {
        if (checked) next.add(item.id);
        else next.delete(item.id);
      }
      return next;
    });
  }

  function startEdit(item: ProbeResult) {
    const node = byId.get(item.id)?.node;
    setEditingId(item.id);
    setEditTitle(node?.title || '');
    setEditUrl(node?.url || item.url);
  }

  function saveEdit(id: string) {
    if (locked || !onUpdateNode) return;
    onUpdateNode(id, { title: editTitle.trim(), url: editUrl.trim() });
    setFixedIds(prev => new Set([...prev, id]));
    setCheckedIds(prev => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    setEditingId(null);
  }

  async function openExternalUrl(url: string) {
    try {
      const pluginAction = host().weborg?.pluginAction;
      if (pluginAction) {
        const result = await pluginAction('web', 'activate', { url });
        if (result?.ok === false) setError(result.reason || '无法打开该网址');
        return;
      }
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function applyRemoval() {
    if (locked || !checkedIds.size) return;
    const { nodes: next } = removeWebUrls(nodes, [...checkedIds]);
    onApplyNodes(next);
    const newlyEmpty = findNewlyEmptyDirectories(nodes, next);
    if (newlyEmpty.length > 0) {
      setAfterNodes(next);
      setEmptyDirs(newlyEmpty);
      setEmptyChecked(new Set(newlyEmpty.map(dir => dir.id)));
      setPhase('emptyDirs');
    } else {
      onClose();
    }
  }

  function toggleEmpty(id: string) {
    setEmptyChecked(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function removeSelectedEmptyDirs() {
    if (locked || !afterNodes || !emptyChecked.size) {
      onClose();
      return;
    }
    onApplyNodes(removeNodes(afterNodes, [...emptyChecked]));
    onClose();
  }

  if (phase === 'emptyDirs') {
    const emptyEntries = afterNodes ? entries(afterNodes) : [];
    return <Dialog
      title="发现空目录"
      busy={false}
      onClose={onClose}
      footer={<div className="settings-dialog-actions">
        <Button data-fh-cancel onClick={onClose}>保留空目录</Button>
        <Button variant="destructive" disabled={locked || !emptyChecked.size} onClick={removeSelectedEmptyDirs}>
          删除所选空目录（{emptyChecked.size}）
        </Button>
      </div>}
    >
      <p className="mb-3 text-sm text-muted-foreground">剔除失效网址后，以下目录已无任何网页或子目录，是否一并删除？删除操作支持撤销。</p>
      <ul className="space-y-1.5">
        {emptyDirs.map(dir => {
          const checked = emptyChecked.has(dir.id);
          return <li key={dir.id} className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted/60">
            <Checkbox
              id={`empty-dir-${dir.id}`}
              checked={checked}
              onCheckedChange={() => toggleEmpty(dir.id)}
              aria-label={`删除空目录 ${dir.title || dir.id}`}
            />
            <label htmlFor={`empty-dir-${dir.id}`} className="min-w-0 flex-1 cursor-pointer truncate text-sm">
              {nodeFullPath(emptyEntries, dir.id)}
            </label>
          </li>;
        })}
      </ul>
    </Dialog>;
  }

  if (phase === 'probing') {
    const completed = progress?.completed ?? 0;
    const total = progress?.total ?? targets.length;
    const percent = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
    return <Dialog
      title="探测网页链接"
      busy={false}
      onClose={cancelProbe}
      footer={<div className="settings-dialog-actions">
        <Button data-fh-cancel onClick={cancelProbe}>取消</Button>
      </div>}
    >
      <div className="space-y-3" role="status">
        <div className="flex items-center justify-between gap-2 text-sm">
          <span>正在探测（并发 {concurrency}）…</span>
          <span className="tabular-nums text-muted-foreground">{completed} / {total}（{percent}%）</span>
        </div>
        <Progress value={percent} aria-label="探测进度" />
        <p className="text-xs text-muted-foreground">
          可访问 {progress?.ok ?? 0} · 失效 {progress?.dead ?? 0} · 需确认 {progress?.warning ?? 0}
          {progress?.skipped ? ` · 已跳过 ${progress.skipped}` : ''}
        </p>
        {progress?.currentUrl ? (
          <p className="truncate text-xs text-muted-foreground" title={progress.currentUrl}>
            最近完成：{progress.currentUrl}
          </p>
        ) : null}
      </div>
    </Dialog>;
  }

  if (phase === 'result') {
    const renderGroup = (title: string, items: ProbeResult[], badgeVariant: 'destructive' | 'secondary') => {
      if (!items.length) return null;
      const allChecked = items.every(item => checkedIds.has(item.id));
      return <section className="space-y-2" aria-label={title}>
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">{title}（{items.length}）</h3>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => setGroupChecked(items, !allChecked)}
          >
            {allChecked ? `取消全选${title}` : `全选${title}`}
          </Button>
        </div>
        <ul className="space-y-1.5">
          {items.map(item => {
            const node = byId.get(item.id)?.node;
            const isMixed = Boolean(node?.children?.length);
            const checked = checkedIds.has(item.id);
            const isEditing = editingId === item.id;
            const isFixed = fixedIds.has(item.id);
            const displayName = node?.title || item.url;
            return <li key={item.id} className="space-y-2 rounded-lg border border-border px-2.5 py-2">
              <div className="flex items-start gap-2.5">
                <Checkbox
                  id={`probe-item-${item.id}`}
                  checked={checked}
                  onCheckedChange={() => toggleChecked(item.id)}
                  className="mt-0.5"
                  aria-label={`勾选剔除 ${displayName}`}
                />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <label htmlFor={`probe-item-${item.id}`} className="cursor-pointer truncate text-sm font-medium">{displayName}</label>
                    {isFixed ? <Badge variant="outline">已修改</Badge> : <Badge variant={badgeVariant}>{item.reason}</Badge>}
                    {isMixed ? <span className="text-xs text-muted-foreground">仅清空 URL、保留目录</span> : null}
                  </div>
                  <button
                    type="button"
                    onClick={() => void openExternalUrl(node?.url || item.url)}
                    className="block max-w-full cursor-pointer truncate border-0 bg-transparent p-0 text-left text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    title={`在浏览器中打开：${node?.url || item.url}`}
                  >
                    {node?.url || item.url}
                  </button>
                  <div className="text-xs text-muted-foreground">目录：{nodePath(all, item.id)}</div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {onUpdateNode ? <Button
                    size="icon-xs"
                    variant="ghost"
                    disabled={locked}
                    aria-label={`编辑节点 ${displayName}`}
                    title="直接编辑修复"
                    onClick={() => isEditing ? setEditingId(null) : startEdit(item)}
                  >
                    <PencilIcon className="size-3.5" aria-hidden="true" />
                  </Button> : null}
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`打开网页 ${displayName}`}
                    title="在浏览器中打开"
                    onClick={() => void openExternalUrl(node?.url || item.url)}
                  >
                    <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                  {onLocateNode ? <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`定位节点 ${displayName}`}
                    title="在目录中定位"
                    onClick={() => { onLocateNode(item.id); onClose(); }}
                  >
                    <LocateIcon className="size-3.5" aria-hidden="true" />
                  </Button> : null}
                </div>
              </div>
              {isEditing ? <div className="space-y-2 border-t border-border pt-2 pl-6">
                <Input
                  aria-label="编辑标题"
                  placeholder="标题"
                  value={editTitle}
                  onChange={event => setEditTitle(event.target.value)}
                />
                <Input
                  aria-label="编辑网址"
                  placeholder="https://..."
                  value={editUrl}
                  onChange={event => setEditUrl(event.target.value)}
                />
                <div className="flex justify-end gap-1.5">
                  <Button size="xs" variant="ghost" onClick={() => setEditingId(null)}>取消</Button>
                  <Button size="xs" variant="default" disabled={locked} onClick={() => saveEdit(item.id)}>保存修改</Button>
                </div>
              </div> : null}
            </li>;
          })}
        </ul>
      </section>;
    };

    return <Dialog
      title="网页探测结果"
      busy={false}
      fixedHeight={selectable.length > 0}
      notice={error}
      onClose={onClose}
      footer={<div className="settings-dialog-actions flex-wrap">
        {selectable.length > 0 ? <div className="mr-auto flex flex-wrap gap-1.5">
          <Button size="sm" variant="ghost" onClick={() => setCheckedIds(new Set(dead.map(item => item.id)))}>仅选失效</Button>
          <Button size="sm" variant="ghost" onClick={() => setCheckedIds(new Set(selectable.map(item => item.id)))}>全选</Button>
          <Button size="sm" variant="ghost" onClick={() => setCheckedIds(new Set())}>取消全选</Button>
        </div> : null}
        <Button data-fh-cancel onClick={onClose}>关闭</Button>
        {selectable.length > 0 ? <Button variant="destructive" disabled={locked || !checkedIds.size} onClick={applyRemoval}>
          剔除所选（{checkedIds.size}）
        </Button> : null}
      </div>}
    >
      <p className="mb-3 text-sm text-muted-foreground" role="status">
        可访问 {okCount} · 失效 {dead.length} · 需确认 {warning.length}{skippedCount ? ` · 已跳过 ${skippedCount}` : ''}
      </p>
      {selectable.length === 0 ? (
        <p className="text-sm">全部可探测的网页均可正常访问。</p>
      ) : (
        <div className="space-y-4">
          {renderGroup('失效链接', dead, 'destructive')}
          {renderGroup('需人工确认', warning, 'secondary')}
        </div>
      )}
    </Dialog>;
  }

  return <Dialog
    title="探测网页链接"
    busy={false}
    onClose={onClose}
    notice={error}
    footer={<div className="settings-dialog-actions">
      <Button data-fh-cancel onClick={onClose}>取消</Button>
      <Button variant="default" disabled={!targets.length || preview} onClick={() => void startProbe()}>
        开始探测
      </Button>
    </div>}
  >
    <FieldGroup className="space-y-3">
      <p className="text-sm text-muted-foreground">
        {targets.length ? `将探测当前目录中的 ${targets.length} 个网页链接（跳过纯目录与非 HTTP/HTTPS 协议）。` : '当前目录没有可探测的网页链接。'}
      </p>
      {preview ? <p className="text-sm text-muted-foreground">浏览器预览不支持网络探测，请在 FlowHub App 中使用。</p> : null}
      <Field>
        <FieldLabel htmlFor="web-probe-concurrency">并发数（{MIN_CONCURRENCY}–{MAX_CONCURRENCY}）</FieldLabel>
        <Input
          id="web-probe-concurrency"
          type="number"
          min={MIN_CONCURRENCY}
          max={MAX_CONCURRENCY}
          value={concurrency}
          onChange={event => setConcurrency(Number(event.target.value))}
          aria-label="探测并发数"
        />
      </Field>
    </FieldGroup>
  </Dialog>;
}
