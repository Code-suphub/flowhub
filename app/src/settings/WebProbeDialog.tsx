import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Dialog, Input } from '../shared/ui';
import { Checkbox } from '../components/ui/checkbox';
import { Badge } from '../components/ui/badge';
import { Field, FieldGroup, FieldLabel } from '../components/ui/field';
import { call, readonly } from './api';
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

/** 网页链接探测与失效清理弹窗（含空目录二次确认弹窗）。 */
export function WebProbeDialog({
  nodes,
  locked,
  onClose,
  onApplyNodes,
}: {
  nodes: WebNode[];
  locked: boolean;
  onClose: () => void;
  onApplyNodes: (next: WebNode[]) => void;
}) {
  const preview = readonly();
  const [phase, setPhase] = useState<Phase>('config');
  const [concurrency, setConcurrency] = useState<number>(loadConcurrency);
  const [error, setError] = useState('');
  const [results, setResults] = useState<ProbeResult[]>([]);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [emptyDirs, setEmptyDirs] = useState<WebNode[]>([]);
  const [emptyChecked, setEmptyChecked] = useState<Set<string>>(() => new Set());
  const [afterNodes, setAfterNodes] = useState<WebNode[] | null>(null);
  const runIdRef = useRef(0);

  const all = useMemo(() => entries(nodes), [nodes]);
  const byId = useMemo(() => new Map(all.map(entry => [entry.node.id, entry])), [all]);
  const targets = useMemo(
    () => all.filter(entry => Boolean(entry.node.url?.trim())).map(entry => ({ id: entry.node.id, url: entry.node.url!.trim() })),
    [all],
  );

  useEffect(() => () => { runIdRef.current += 1; }, []);

  async function startProbe() {
    if (preview) {
      setError('浏览器预览不支持网络探测，请在 FlowHub App 中使用。');
      return;
    }
    const clamped = Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, Math.round(concurrency) || DEFAULT_CONCURRENCY));
    setConcurrency(clamped);
    saveConcurrency(clamped);
    setError('');
    setPhase('probing');
    const runId = ++runIdRef.current;
    try {
      const response = await call<ProbeResult[]>('probeWebLinks', targets, clamped);
      if (runId !== runIdRef.current) return;
      const list = Array.isArray(response) ? response : [];
      setResults(list);
      setCheckedIds(new Set(list.filter(item => item.status === 'dead').map(item => item.id)));
      setPhase('result');
    } catch (err) {
      if (runId !== runIdRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
      setPhase('config');
    }
  }

  function cancelProbe() {
    runIdRef.current += 1;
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
    return <Dialog
      title="探测网页链接"
      busy={false}
      onClose={cancelProbe}
      footer={<div className="settings-dialog-actions">
        <Button data-fh-cancel onClick={cancelProbe}>取消</Button>
      </div>}
    >
      <p className="text-sm text-muted-foreground">
        正在以并发数 {concurrency} 探测 {targets.length} 个网页链接，请稍候…
      </p>
    </Dialog>;
  }

  if (phase === 'result') {
    const renderGroup = (title: string, items: ProbeResult[], badgeVariant: 'destructive' | 'secondary') => {
      if (!items.length) return null;
      return <section className="space-y-2" aria-label={title}>
        <h3 className="text-sm font-semibold">{title}（{items.length}）</h3>
        <ul className="space-y-1.5">
          {items.map(item => {
            const node = byId.get(item.id)?.node;
            const isMixed = Boolean(node?.children?.length);
            const checked = checkedIds.has(item.id);
            return <li key={item.id} className="flex items-start gap-2.5 rounded-lg border border-border px-2.5 py-2">
              <Checkbox
                id={`probe-item-${item.id}`}
                checked={checked}
                onCheckedChange={() => toggleChecked(item.id)}
                className="mt-0.5"
                aria-label={`勾选剔除 ${node?.title || item.url}`}
              />
              <label htmlFor={`probe-item-${item.id}`} className="min-w-0 flex-1 cursor-pointer space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-sm font-medium">{node?.title || item.url}</span>
                  <Badge variant={badgeVariant}>{item.reason}</Badge>
                  {isMixed ? <span className="text-xs text-muted-foreground">仅清空 URL、保留目录</span> : null}
                </div>
                <div className="truncate text-xs text-muted-foreground">{item.url}</div>
                <div className="text-xs text-muted-foreground">目录：{nodePath(all, item.id)}</div>
              </label>
            </li>;
          })}
        </ul>
      </section>;
    };

    return <Dialog
      title="网页探测结果"
      busy={false}
      fixedHeight={selectable.length > 0}
      onClose={onClose}
      footer={<div className="settings-dialog-actions flex-wrap">
        {selectable.length > 0 ? <div className="mr-auto flex flex-wrap gap-1.5">
          <Button size="sm" variant="ghost" onClick={() => setCheckedIds(new Set(dead.map(item => item.id)))}>全选失效</Button>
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
