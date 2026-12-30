import { isComposingKey } from '../shared/shortcuts';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Ellipsis, Eye, GripVerticalIcon, LayoutGrid, Lock, LockOpen, Minimize2, Pin, Plus, RotateCcw, SlidersHorizontal, XIcon } from 'lucide-react';
import { Button, Dialog, Input } from '../shared/ui';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '../components/ui/empty';
import { Field, FieldGroup, FieldLabel, FieldTitle } from '../components/ui/field';
import { EmptyState, Select, Switch, Tooltip } from '../shared/controls';
import { nativeHost } from '../shared/native';
import { useDraftClose } from '../shared/useDraftClose';
import { BoardDialog, type BoardAction } from './BoardDialog';
import { DraftPreview } from './DraftPreview';
import { OverviewOptions } from './OverviewOptions';
import { overviewOptions } from '../surfaces/overview-options';
import { WidgetSurface } from './WidgetSurface';
import { useCanvasGlass } from './useCanvasGlass';
import { useCanvasPassThrough } from './useCanvasPassThrough';
import { defaultGlassAppearance, defaultGlassStyle, defaultTransparency, resolveWidgetAppearanceFallback, validGlassAppearance, validGlassStyle, validTransparency, type ResolvedWidgetAppearance, type WidgetGlassAppearance, type WidgetGlassStyle } from './glass';
import { GlassTransparency } from './GlassTransparency';
import { GlassAppearance } from './GlassAppearance';
import { GlassStyle } from './GlassStyle';
import { AppearancePicker } from '../shared/Appearance';
import { LocalOverview } from '../surfaces/LocalOverview';
import { useCanvasActivity, type CanvasLifecycle } from './useCanvasActivity';
import { CompactBar, CompactSettings } from './CompactBar';
import { compactDemo, compactStatus, initialPresentation, presentationValue, type Favorite, type Presentation } from './compact-model';
import { browserDetailUrl } from './detail-navigation';
import { host, initialLayout, isLayout, minimum, normalize, cardConfig, hasCardSurface, type Card, type Config, type FrameHandle, type Invoke, type Layout, type Point, type Source } from './model';

type Editor = { boardId: string; card?: Card };
type ReturnTarget = { boardId: string; cardId: string; invalid?: boolean; plugin?: string; requestId?: string };
type DetailFailure = ReturnTarget & { selection?: Config; message: string };
type Menu = { kind: 'context' | 'toolbar'; card?: Card; x: number; y: number; pointer: boolean; lastItem?: boolean; glassPanel?: boolean };

function ToolbarToggle({ id, label, checked, disabled, icon, onChange }: {
  id: string; label: string; checked: boolean; disabled: boolean; icon: React.ReactElement; onChange(value: boolean): void;
}) {
  return <>
    <Tooltip content={label}>
      <Button id={id} role="switch" aria-checked={checked} aria-label={label} variant="ghost"
        disabled={disabled} onClick={() => onChange(!checked)}>{icon}</Button>
    </Tooltip>
    <label htmlFor={id} className="sr-only">{label}</label>
  </>;
}
type Gesture = { id: string; pointer: number; node: HTMLElement; resize: boolean; origin: Point; left: number; top: number; width: number; height: number; moved: boolean; wanted?: Point; target: string | null; grown: number };

// Draft object key order is irrelevant. Array order (e.g. metrics) is meaningful.
function draftKey(config: Config) {
  return JSON.stringify(config, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

function EditorDialog({ locked, glass, transparency, overviewVisible, editor, sources, invoke, preview, onClose, onSave }: {
  locked: boolean; glass: boolean; transparency: number; overviewVisible: boolean; editor: Editor; sources: Source[]; invoke?: Invoke; preview: string | null;
  onClose(): void; onSave(plugin: string, title: string, config: Config): Promise<void>;
}) {
  const [plugin, setPlugin] = useState(editor.card?.plugin || ''), [title, setTitle] = useState(editor.card?.title || '');
  const [ready, setReady] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const handle = useRef<FrameHandle | null>(null), saving = useRef(false), alive = useRef(true);
  const frozenSource = useRef<{ plugin: string; source?: Source }>({ plugin, source: sources.find(source => source.id === plugin && hasCardSurface(source)) });
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  if (frozenSource.current.plugin !== plugin) frozenSource.current = { plugin, source: sources.find(source => source.id === plugin && hasCardSurface(source)) };
  const source = frozenSource.current.source, availableSource = sources.find(source => source.id === plugin && hasCardSurface(source));
  const lockGeneration = useRef(0);
  useLayoutEffect(() => { if (locked) lockGeneration.current++; }, [locked]);
  const canSave = !locked && (Boolean(source?.builtin) || ready);
  const sourceChanged = source && (!availableSource || JSON.stringify(source.lastLoadedAt) !== JSON.stringify(availableSource.lastLoadedAt));
  const existing = editor.card?.plugin === plugin ? editor.card : undefined;
  const [draft, setDraft] = useState<Config>(editor.card?.config ?? {});
  const presentation = source?.widget?.presentation;
  const split = Boolean(source?.builtin || presentation?.preview === 'host');
  const studio = Boolean(source?.builtin || presentation);
  const initialDraft = useRef<string | undefined>(undefined);
  const latestDraft = useRef<Config>(editor.card?.config ?? {});
  function receiveDraft(config: Config) {
    if (saving.current) return;
    // The editor supplies normalized defaults before the first user edit.
    initialDraft.current ??= draftKey(config);
    latestDraft.current = config;
    setDraft(config);
  }
  const hasChanged = (current: Config) => source?.builtin
    ? draftKey(overviewOptions(current)) !== draftKey(overviewOptions(existing?.config))
    : initialDraft.current !== undefined && draftKey(current) !== initialDraft.current;
  const changed = hasChanged(draft);
  const dirty = changed || title.trim() !== (editor.card?.title ?? '').trim() || Boolean(editor.card && !existing);
  // 关闭/切换来源时实时读取最新草稿，避免 postMessage 连续到达时命中旧渲染闭包
  const isDirtyNow = () => hasChanged(latestDraft.current) || title.trim() !== (editor.card?.title ?? '').trim() || Boolean(editor.card && !existing);
  const { request, confirmation } = useDraftClose(isDirtyNow, busy);
  // A mode change suspends a dirty editor. An untouched editor can safely close.
  useEffect(() => { if (locked && !dirty && !busy && !error) onClose(); }, [locked, dirty, busy, error, onClose]);
  function close() { if (!saving.current) request(onClose); }
  function switchSource(value: string) {
    if (locked || value === plugin || saving.current) return;
    request(() => {
      initialDraft.current = undefined;
      handle.current = null;
      setReady(false);
      setError('');
      const nextDraft = editor.card?.plugin === value ? editor.card.config ?? {} : {};
      latestDraft.current = nextDraft;
      setDraft(nextDraft);
      setPlugin(value);
    });
  }
  const [fields, setFields] = useState(false);
  useEffect(() => {
    if (studio && invoke) void invoke('plugin_canvas_api', { action: 'fit', payload: {
      width: Math.max(innerWidth, 884), height: Math.max(innerHeight, 700),
    } }).catch(() => {});
  }, [studio, invoke]);
  useEffect(() => {
    if (studio && ready) handle.current?.editorChange({ title: title.trim() });
  }, [studio, ready, title]);
  const heading = studio ? <span className="fh-widget-heading">
    <SlidersHorizontal size={17} />组件设置
    <Button variant="ghost" size="sm" aria-expanded={fields} aria-controls="cardFields"
      disabled={busy || locked} title="组件来源与卡片名称" onClick={() => setFields(!fields)}>{source?.title}<ChevronDown /></Button>
  </span> : editor.card ? '编辑组件' : '添加组件';
  return <Dialog title={heading} onClose={close} busy={busy} notice={studio ? '' : error}
    className={studio ? 'canvas-editor-dialog fh-widget-studio' : source?.widget ? 'canvas-editor-dialog' : 'canvas-editor-dialog canvas-simple-editor'}>
    <form id="widgetForm" className="grid gap-3" onSubmit={async event => {
      event.preventDefault(); const current = handle.current;
      if (confirmation || saving.current || !canSave || (!source?.builtin && !current)) return;
      const generation = lockGeneration.current;
      saving.current = true; setBusy(true); setError('');
      try {
        if (new Blob([title.trim()]).size > 120) throw Error('名称过长，请缩短至 120 字节以内（约 40 个汉字）。');
        const config = source?.builtin ? overviewOptions(draft) : await current!.save();
        if (!alive.current || current !== handle.current) return;
        if (generation !== lockGeneration.current) throw Error('编辑状态已变更，请重新保存。');
        await onSave(plugin, title.trim(), config);
        if (alive.current && current === handle.current) onClose();
      } catch (error) { if (alive.current && current === handle.current) setError(String(error)); }
      finally { saving.current = false; if (alive.current) setBusy(false); }
    }}>
      {locked && <p role="status">修改已保留。请在设置中解除锁定或退出仅查看模式后继续。</p>}
      {sourceChanged ? <p role="status">插件已变更，当前编辑草稿仍保留；如需新版编辑器，请先取消并重新打开。</p> : null}
      <FieldGroup id="cardFields" inert={locked} hidden={studio && !fields} className="canvas-editor-fields gap-3">
        <Field data-disabled={busy}><FieldTitle id="sourceLabel">组件来源</FieldTitle><Select id="source" label="组件来源" labelledBy="sourceLabel" popupClassName="canvas-editor-select-popup" value={plugin} disabled={busy} options={[{ value: '', label: '请选择组件', disabled: true }, ...sources.filter(hasCardSurface).map(source => ({ value: source.id, label: source.title, group: source.builtin ? '内置组件' : '插件组件' }))]}
          onChange={switchSource} /></Field>
        {source ? <Field data-disabled={busy}><FieldLabel htmlFor="cardTitle">卡片名称</FieldLabel><Input id="cardTitle" value={title} maxLength={60} disabled={busy} placeholder={source.title} onChange={event => setTitle(event.target.value)} /></Field> : null}
      </FieldGroup>
      <div inert={busy || locked} className={split ? 'draft-studio' : 'contents'}>
        {split && source && <DraftPreview key={plugin} source={source} card={existing} config={draft} title={title.trim()}
          glass={glass} transparency={transparency} invoke={invoke} preview={preview} />}
        {source?.builtin && <OverviewOptions config={draft} change={next => { latestDraft.current = next; setDraft(next); }} />}
        {source?.widget && <WidgetSurface key={'editor-' + plugin} kind="editor" glass={glass} transparency={transparency} overviewVisible={overviewVisible}
          source={source} card={existing} invoke={invoke} preview={preview} onRequestClose={close} onDraft={studio ? receiveDraft : undefined}
          onEditor={(value, isReady) => { handle.current = value; setReady(isReady); }} />}
      </div>
      {source?.widget && !ready && <p role="status">等待插件编辑器就绪…</p>}
    </form>
    {source ? <div className="canvas-editor-actions">
      {studio && <>
        <Button variant="ghost" disabled={!canSave || busy} onClick={() => { setError(''); if (source.builtin) { latestDraft.current = {}; setDraft({}); } else handle.current?.editorChange({ reset: true }); }}><RotateCcw />恢复默认</Button>
        {error && <span role="alert">{error}</span>}
        <Button onClick={close} disabled={busy}>取消</Button>
      </>}
      {!studio && <Button variant="ghost" disabled={busy} onClick={close}>取消</Button>}
      <Button type="submit" form="widgetForm" className={studio ? 'fh-widget-save' : 'primary'} disabled={!canSave || busy}>{busy ? '保存中…' : studio && !source.builtin ? '保存' : editor.card ? '保存修改' : '添加到画布'}</Button>
    </div> : null}
    {confirmation}
  </Dialog>;
}

const CARD_CONTROL_SELECTOR = 'button, input, select, textarea, label, a, [role="switch"], [role="slider"], [role="combobox"], [role="listbox"], [role="option"], [role="tab"], [contenteditable="true"]';

export function Canvas() {
  const invoke = nativeHost()?.core?.invoke, previewParam = new URLSearchParams(location.search).get('preview');
  const demo = !invoke && previewParam === 'demo';
  let preview: string | null = null, previewError = '';
  if (!invoke && previewParam !== null && !demo) {
    try {
      const url = new URL(previewParam);
      if (!['http:', 'https:'].includes(url.protocol)) throw Error();
      if (!url.pathname.endsWith('/')) url.pathname += '/';
      url.search = ''; url.hash = ''; preview = url.href;
    } catch { previewError = '预览地址无效，请使用完整的 HTTP 或 HTTPS 插件预览地址，或返回画布预览。'; }
  }
  const [layout, setLayout] = useState(initialLayout), layoutRef = useRef(layout);
  const [presentation, setPresentation] = useState(initialPresentation), presentationRef = useRef(presentation);
  const [compactBusy, setCompactBusy] = useState(false), compactPending = useRef(false), [compactSettings, setCompactSettings] = useState(false), [compactError, setCompactError] = useState('');
  const [sources, setSources] = useState<Source[]>([]), sourcesRef = useRef(sources);
  const [notice, setNotice] = useState(''), [loaded, setLoaded] = useState(false), [inactive, setInactive] = useState(false);
  const [framesReady, setFramesReady] = useState(false), [refreshError, setRefreshError] = useState('');
  const refreshCanvas = useRef<() => void>(() => {});
  const [previewFailure, setPreviewFailure] = useState(false);
  const [viewOnlyBusy, setViewOnlyBusy] = useState(false), [layoutLockBusy, setLayoutLockBusy] = useState(false);
  const modeRevision = useRef({ viewOnly: 0, layoutLocked: 0, glass: 0, glassTransparency: 0, glassAppearance: 0, glassStyle: 0 }), modePending = useRef(false);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [boardAction, setBoardAction] = useState<BoardAction | null>(null);
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<Menu | null>(null);
  const [glassBusy, setGlassBusy] = useState(false);
  const [resolvedAppearance, setResolvedAppearance] = useState<ResolvedWidgetAppearance>('follow');
  const [selected, setSelected] = useState<ReturnTarget | null>(null), [detailFailure, setDetailFailure] = useState<DetailFailure | null>(null), [openingDetail, setOpeningDetail] = useState(false);
  const detailSequence = useRef(0);
  const returnTarget = useRef<ReturnTarget | null>(null);
  const returnRevision = useRef(0);
  const restoredReturns = useRef(new Set<string>());
  const canvas = useRef<HTMLElement>(null), toolbar = useRef<HTMLElement>(null), menuNode = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null), suppressClick = useRef(0), saving = useRef(0), saveTail = useRef(Promise.resolve());
  const fitted = useRef(''), alive = useRef(true);
  const restoredGeometryFit = useRef(false);
  const activity = useCanvasActivity(invoke, () => { cancelGesture(); setMenu(null); }, message => { setRefreshError(message); setNotice(message); });
  const board = layout.boards.find(board => board.id === layout.active)!;
  const glass = useCanvasGlass(invoke, loaded && layout.glass === true, presentation.collapsed);
  const passThroughBlocked = !loaded || Boolean(menu || editor || boardAction || compactSettings);
  const { setGestureActive } = useCanvasPassThrough(invoke, passThroughBlocked, presentation.collapsed);
  const transparency = validTransparency(layout.glassTransparency) ? layout.glassTransparency : defaultTransparency;
  const glassAppearance: WidgetGlassAppearance = validGlassAppearance(layout.glassAppearance) ? layout.glassAppearance : defaultGlassAppearance;
  const glassStyle: WidgetGlassStyle = validGlassStyle(layout.glassStyle) ? layout.glassStyle : defaultGlassStyle;
  const effectiveAppearance: ResolvedWidgetAppearance = glass
    ? (resolvedAppearance !== 'follow' ? resolvedAppearance : resolveWidgetAppearanceFallback(glassAppearance))
    : 'follow';
  // Only editor samples and browser previews use this variable. The live panes use AppKit.
  useLayoutEffect(() => {
    const root = document.documentElement.style;
    root.setProperty('--fh-card-transparency', transparency + '%');
    return () => { root.removeProperty('--fh-card-transparency'); };
  }, [transparency]);
  const viewOnly = layout.viewOnly === true;
  const layoutLocked = layout.layoutLocked === true, editingDisabled = demo || viewOnly || layoutLocked || layoutLockBusy || viewOnlyBusy || compactBusy;
  const menuCard = menu?.card;
  const overviewVisible = board.cards.some(card => card.plugin === 'builtin:local-overview');
  const width = Math.max(320, ...board.cards.map(card => (card.x || 0) + (card.width || 184)));
  const height = Math.max(120, ...board.cards.map(card => (card.y || 0) + (card.height || 184)));
  const current = useRef({ editor, boardAction, menu, compactSettings }); current.current = { editor, boardAction, menu, compactSettings };
  const modalOpen = () => !!(current.current.editor || current.current.boardAction || current.current.compactSettings);
  const moreButton = () => toolbar.current?.querySelector<HTMLButtonElement>('#canvasMore');
  function closeMenu(restore = false) {
    const active = current.current.menu;
    setMenu(null);
    if (!restore || !active) return;
    if (active.kind === 'toolbar') moreButton()?.focus();
    else if (active.card) [...(canvas.current?.querySelectorAll<HTMLElement>('[data-id]') || [])].find(node => node.dataset.id === active.card?.id)?.focus();
  }
  const api = <T = unknown,>(action: string, payload: unknown = {}) => invoke!<T>('plugin_canvas_api', { action, payload });
  async function changeGlassMode(enabled: boolean) {
    if (!invoke || glassBusy || demo || !loaded) return;
    const revision = modeRevision.current.glass;
    setGlassBusy(true); setNotice('');
    try {
      await api('setGlass', { enabled });
      if (alive.current && revision === modeRevision.current.glass) {
        window.dispatchEvent(new CustomEvent('flowhub:canvas-glass', { detail: enabled }));
      }
    } catch (error) { if (alive.current) setNotice(String(error)); }
    finally { if (alive.current) setGlassBusy(false); }
  }
  function cancelGesture() {
    const g = gesture.current;
    if (!g) return;
    gesture.current = null;
    setGestureActive(false);
    Object.assign(g.node.style, { left: `${g.left}px`, top: `${g.top}px`, width: `${g.width}px`, height: `${g.height}px` });
    g.node.classList.remove('moving');
    canvas.current?.querySelectorAll('.swap-target').forEach(node => node.classList.remove('swap-target'));
    if (g.node.hasPointerCapture(g.pointer)) g.node.releasePointerCapture(g.pointer);
    if (g.moved) suppressClick.current = Date.now() + 150;
  }
  function fitSurface() {
    if (!loaded || !invoke || !activity.isActive() || presentationRef.current.collapsed || compactPending.current || gesture.current || modalOpen() || !canvas.current || !toolbar.current) return;
    if (restoredGeometryFit.current) { restoredGeometryFit.current = false; return; }
    const width = Math.max(360, canvas.current.offsetWidth + 32, toolbar.current.scrollWidth + 32);
    const height = canvas.current.offsetTop + canvas.current.offsetHeight + 16, key = `${width}:${height}`;
    if (key === fitted.current) return;
    fitted.current = key; void api('fit', { width, height }).catch(() => { fitted.current = ''; });
  }
  function acceptPresentation(value: unknown) {
    if (!alive.current) return;
    const next = presentationValue(value);
    if (!next || next.revision < presentationRef.current.revision) return;
    if (next.collapsed !== presentationRef.current.collapsed) { cancelGesture(); setMenu(null); }
    presentationRef.current = next; setPresentation(next);
  }
  async function changeCompact(action: 'configureCompact' | 'setCompact' | 'snapCompact', payload: Record<string, unknown>): Promise<boolean> {
    if (!loaded || compactPending.current || modePending.current) return false;
    compactPending.current = true; setCompactBusy(true); setCompactError('');
    cancelGesture(); setMenu(null);
    try {
      await saveTail.current;
      if (invoke) { const result = await api<{ presentation: Presentation }>(action, payload); acceptPresentation(result.presentation); }
      else {
        const current = presentationRef.current, next = { ...current, revision: current.revision + 1 };
        if (action === 'configureCompact') { next.enabled = payload.enabled === true; next.favorites = payload.favorites as Favorite[]; if (!next.enabled) next.collapsed = false; }
        if (action === 'setCompact') next.collapsed = next.enabled && payload.collapsed === true;
        acceptPresentation(next);
      }
      if (action === 'setCompact') requestAnimationFrame(() => { if (!current.current.menu && !modalOpen() && document.activeElement === document.body) document.getElementById(presentationRef.current.collapsed ? 'expandCanvas' : 'collapseCanvas')?.focus(); });
      return true;
    } catch (error) { if (alive.current) { const message = `切换紧凑入口失败：${String(error)}`; setNotice(message); setCompactError(message); } return false; }
    finally { compactPending.current = false; if (alive.current) setCompactBusy(false); }
  }
  // Keep separate persisted and displayed layouts. A queued change is replayed
  // against the last successful write, never against a rejected snapshot.
  type Edit = { apply(base: Layout): Layout; preview: boolean };
  const writes = useRef<Edit[]>([]);
  const persisted = useRef<Layout | null>(null);
  const liveFields = (base: Layout): Layout => ({
    ...layoutRef.current, boards: base.boards, active: base.active, pinned: base.pinned,
  });
  function showLayout(next: Layout) {
    layoutRef.current = next;
    if (alive.current) setLayout(next);
  }
  function commit(change: (draft: Layout) => void, moving?: string, wanted?: Point, target?: string | null,
    mode: 'normal' | 'presentation' | 'editor' | 'inline' = 'normal') {
    const presentation = mode === 'presentation';
    const boardId = layoutRef.current.active;
    const canWrite = () => !layoutRef.current.viewOnly && (presentation || !layoutRef.current.layoutLocked);
    if (!loaded || modePending.current || compactPending.current || demo || !canWrite()) return;
    const edit: Edit = {
      preview: mode === 'normal' || presentation,
      apply(base) {
        if (!canWrite() || (!presentation && base.active !== boardId)) throw Error('布局已切换或锁定');
        const draft = structuredClone(base);
        change(draft);
        if (!draft.boards.some(board => board.id === draft.active)) throw Error('布局已移除');
        return normalize(draft, sourcesRef.current, moving, wanted, target);
      },
    };
    persisted.current ??= layoutRef.current;
    writes.current.push(edit);
    saving.current++;
    if (edit.preview) {
      try { showLayout(edit.apply(layoutRef.current)); } catch { /* Report at the head of the queue. */ }
    }
    setMenu(null);
    const written = saveTail.current.then(async () => {
      try {
        const snapshot = edit.apply(liveFields(persisted.current!));
        let message = '';
        if (invoke) {
          const result = await api<{warning?: string}>('save', snapshot.layoutLocked && presentation ? { active: snapshot.active, pinned: snapshot.pinned } : snapshot);
          message = result?.warning ?? '';
        } else {
          localStorage.setItem('flowhub-canvas-preview', JSON.stringify(snapshot));
          message = preview ? '浏览器预览 · 只读模拟数据' : '浏览器预览';
        }
        persisted.current = snapshot;
        if (alive.current) setNotice(message);
        return true;
      } catch (error) {
        if (alive.current && mode !== 'editor') setNotice(`保存失败：${error}`);
        if (invoke && (layoutRef.current.layoutLocked || layoutRef.current.viewOnly)) {
          try {
            const result = await api<{ layout: Layout }>('get');
            if (isLayout(result.layout)) persisted.current = normalize(result.layout, sourcesRef.current);
          } catch { /* Fall back to the last acknowledged layout. */ }
        }
        return false;
      } finally {
        writes.current.shift();
        saving.current--;
        let next = liveFields(persisted.current!);
        for (const queued of writes.current) {
          if (!queued.preview) continue;
          try { next = queued.apply(next); } catch { /* Revalidate before saving. */ }
        }
        showLayout(next);
        if (!writes.current.length) persisted.current = null;
      }
    });
    saveTail.current = written.then(() => {});
    return written;
  }
  async function configureCard(boardId: string, card: Card, patch: Config) {
    const current = layoutRef.current;
    if (current.active !== boardId || !current.boards.find(board => board.id === boardId)?.cards.some(item => item.id === card.id && item.plugin === card.plugin)) {
      throw Error('卡片已变更，请重新打开');
    }
    const written = commit(draft => {
      const item = draft.boards.find(board => board.id === boardId)!.cards.find(item => item.id === card.id)!;
      if (item.plugin !== card.plugin) throw Error('组件已更换');
      item.config = { ...cardConfig(item), ...patch };
      if (!host().FlowHubWidgetFrame.fitsConfig(item.config)) throw Error('组件配置过大');
    }, undefined, undefined, undefined, 'inline');
    if (!await written) throw Error('未能保存卡片设置');
  }
  const changeCards = (change: (cards: Card[]) => void) => commit(draft => change(draft.boards.find(board => board.id === draft.active)!.cards));
  const changePresentation = (change: (draft: Layout) => void) => commit(change, undefined, undefined, undefined, 'presentation');
  function add(card?: Card) {
    if (!loaded || modePending.current || compactPending.current || demo || layoutRef.current.viewOnly || layoutRef.current.layoutLocked) return;
    if (!sourcesRef.current.some(hasCardSurface)) { setNotice('当前没有可添加的组件'); return; }
    const active = layoutRef.current.boards.find(board => board.id === layoutRef.current.active)!;
    if (!card && active.cards.length >= 32) { setNotice('每个布局最多 32 个组件'); return; }
    setMenu(null); setEditor({ boardId: active.id, card });
    if (invoke && !sourcesRef.current.some(item => item.id === card?.plugin && (item.builtin || item.widget?.presentation))) void api('fit', { width: Math.max(innerWidth, 360), height: Math.max(innerHeight, 560) }).catch(() => {});
  }
  async function openCard(card: Card, selection?: Config, boardId = layoutRef.current.active) {
    const source = sourcesRef.current.find(source => source.id === card.plugin);
    const overview = source?.builtin === 'local-overview';
    if (!source?.widget?.detail && !(overview && invoke)) return;
    const sequence = ++detailSequence.current;
    const title = card.title || sourcesRef.current.find(source => source.id === card.plugin)?.title || '插件详情';
    setOpeningDetail(true); setDetailFailure(null); setSelected({ boardId, cardId: card.id });
    try {
      // Detail ownership is checked against the persisted layout, including a just-added card.
      await saveTail.current;
      if (!alive.current) return;
      const saved = layoutRef.current.boards.find(item => item.id === boardId)?.cards.find(item => item.id === card.id && item.plugin === card.plugin);
      if (!saved) throw Error('原组件已移除或更换');
      const config = { ...cardConfig(saved), ...(selection ? { selection } : {}) };
      if (overview && invoke) await invoke('local_overview_api',{action:'open',boardId,cardId:card.id});
      else if (invoke) await api('detail', { plugin: card.plugin, boardId, cardId: card.id, config, title });
      else location.href = browserDetailUrl(location.href, preview, boardId, card.id, config, title, card.plugin);
    } catch (error) {
      if (alive.current && sequence === detailSequence.current) setDetailFailure({ boardId, cardId: card.id, selection, message: `无法打开详情：${String(error)}` });
    } finally { if (alive.current && sequence === detailSequence.current) setOpeningDetail(false); }
  }
  function restoreReturn(target: ReturnTarget) {
    if (modalOpen() || saving.current) {
      returnTarget.current = target;
      if (!modalOpen()) void saveTail.current.then(() => {
        if (alive.current && returnTarget.current === target) { returnTarget.current = null; restoreReturn(target); }
      });
      return;
    }
    if (target.requestId) {
      if (restoredReturns.current.has(target.requestId)) return;
      restoredReturns.current.add(target.requestId);
    }
    const owner = layoutRef.current.boards.find(board => board.id === target.boardId);
    if (target.invalid || !owner?.cards.some(card => card.id === target.cardId && (!target.plugin || card.plugin === target.plugin))) { setSelected(null); setNotice('原组件已移除或更换，已返回当前画布。'); return; }
    cancelGesture(); setMenu(null); setDetailFailure(null);
    const next = normalize({ ...layoutRef.current, active: target.boardId }, sourcesRef.current);
    layoutRef.current = next; setLayout(next); setSelected(target);
    if (!invoke && !demo) {
      try {
        const stored: unknown = JSON.parse(localStorage.getItem('flowhub-canvas-preview') || 'null');
        if (isLayout(stored)) localStorage.setItem('flowhub-canvas-preview', JSON.stringify({ ...stored, active: target.boardId }));
      } catch { /* Returning remains possible when optional browser storage is unavailable. */ }
    }
  }
  useEffect(() => {
    if (!modalOpen() && loaded && returnTarget.current) {
      const target = returnTarget.current;
      returnTarget.current = null;
      restoreReturn(target);
    }
  }, [editor, boardAction, compactSettings, loaded]);
  async function changeViewOnly(enabled: boolean) {
    if (!invoke || modePending.current || !loaded) return;
    modePending.current = true;
    const revision = modeRevision.current.viewOnly;
    cancelGesture(); setMenu(null);
    setViewOnlyBusy(true);
    try {
      await api('setViewOnly', { enabled });
      if (alive.current && revision === modeRevision.current.viewOnly) window.dispatchEvent(new CustomEvent('flowhub:canvas-view-only', { detail: enabled }));
      setNotice('');
    } catch (error) { setNotice(`切换仅查看模式失败：${error}`); }
    finally { modePending.current = false; setViewOnlyBusy(false); }
  }
  async function changeLayoutLocked(enabled: boolean) {
    if (modePending.current || !loaded) return;
    modePending.current = true; setLayoutLockBusy(true);
    const revision = modeRevision.current.layoutLocked;
    cancelGesture(); setMenu(null);
    try {
      if (invoke) await api('setLayoutLocked', { enabled });
      else {
        await saveTail.current.catch(() => {});
        localStorage.setItem('flowhub-canvas-preview', JSON.stringify({ ...layoutRef.current, layoutLocked: enabled }));
      }
      if (alive.current) {
        if (revision === modeRevision.current.layoutLocked) window.dispatchEvent(new CustomEvent('flowhub:canvas-layout-locked', { detail: enabled }));
        if (invoke) setNotice('');
      }
    } catch (error) { if (alive.current) setNotice(`切换锁定布局失败：${error}`); }
    finally { modePending.current = false; if (alive.current) setLayoutLockBusy(false); }
  }
  const actions = useRef({ fitSurface, openCard, add }); actions.current = { fitSurface, openCard, add };
  useEffect(() => {
    alive.current = true; let stopped = false, request = 0, initialized = false, refreshRequired = true;
    let interval: ReturnType<typeof setInterval> | undefined;
    document.body.classList.toggle('preview', !invoke);
    async function load(initial = false) {
      initial = initial || !initialized;
      const resume = refreshRequired;
      if (stopped || !activity.isActive() || saving.current || gesture.current || (!initial && !resume && (modalOpen() || current.current.menu))) return;
      const sequence = ++request, lifecycleGeneration = activity.generation(), revision = { ...modeRevision.current }, returnVersion = returnRevision.current;
      try {
        if (previewError) throw Error(previewError);
        let nextSources = sourcesRef.current, nextLayout = layoutRef.current, nextReturnTarget: ReturnTarget | undefined, nextPresentation: unknown, nextGeometryRestored = false;
        if (invoke) {
          const data = await invoke<{ layout: Layout; sources: Source[]; returnTarget?: ReturnTarget; presentation?: Presentation; windowGeometryRestored?: boolean; lifecycle?: CanvasLifecycle; material?: { appearance?: string; resolvedAppearance?: string } }>('plugin_canvas_api', { action: 'get', payload: {} });
          if (stopped) return;
          activity.accept(data.lifecycle);
          if (initial) nextLayout = data.layout; nextSources = data.sources;
          if (data.material?.resolvedAppearance === 'dark' || data.material?.resolvedAppearance === 'light-silver' || data.material?.resolvedAppearance === 'follow') {
            if (revision.glassAppearance === modeRevision.current.glassAppearance) setResolvedAppearance(data.material.resolvedAppearance);
          }
          nextReturnTarget = data.returnTarget; nextPresentation = data.presentation;
          nextGeometryRestored = data.windowGeometryRestored === true;
        } else if (demo) {
          if (initial) { const data = compactDemo(); nextLayout = data.layout; nextSources = data.sources; nextPresentation = data.presentation; }
        } else if (initial) {
          try { const stored: unknown = JSON.parse(localStorage.getItem('flowhub-canvas-preview') || 'null'); if (isLayout(stored)) nextLayout = stored; } catch { /* Preview storage is optional. */ }
          if (preview) {
            try {
              const response = await fetch(new URL('widget-preview.json', preview));
              if (!response.ok) throw Error();
              nextSources = [await response.json() as Source];
            } catch { throw Error('无法加载插件预览，请确认预览服务已启动且地址可访问，或返回画布预览。'); }
          }
        }
        if (stopped || !activity.isActive() || lifecycleGeneration !== activity.generation() || sequence !== request || saving.current || gesture.current || (!initial && !resume && (modalOpen() || current.current.menu))) return;
        if (nextPresentation) acceptPresentation(nextPresentation);
        if (initial) restoredGeometryFit.current = nextGeometryRestored && !presentationRef.current.collapsed;
        if (nextReturnTarget && returnVersion === returnRevision.current) returnTarget.current = nextReturnTarget;
        // A user mutation may have finished while the snapshot request was in flight.
        if (!initial) nextLayout = layoutRef.current;
        else nextLayout = { ...nextLayout,
          viewOnly: revision.viewOnly === modeRevision.current.viewOnly ? nextLayout.viewOnly : layoutRef.current.viewOnly,
          layoutLocked: revision.layoutLocked === modeRevision.current.layoutLocked ? nextLayout.layoutLocked : layoutRef.current.layoutLocked,
          glass: revision.glass === modeRevision.current.glass ? nextLayout.glass : layoutRef.current.glass,
          glassTransparency: revision.glassTransparency === modeRevision.current.glassTransparency ? nextLayout.glassTransparency : layoutRef.current.glassTransparency,
          glassAppearance: revision.glassAppearance === modeRevision.current.glassAppearance ? nextLayout.glassAppearance : layoutRef.current.glassAppearance,
          glassStyle: revision.glassStyle === modeRevision.current.glassStyle ? nextLayout.glassStyle : layoutRef.current.glassStyle,
        };
        if (!isLayout(nextLayout)) throw Error('组件布局无效');
        sourcesRef.current = nextSources; setSources(nextSources);
        const normalized = normalize(nextLayout, nextSources); layoutRef.current = normalized; setLayout(normalized);
        if (initialized && returnTarget.current) { const target = returnTarget.current; returnTarget.current = null; restoreReturn(target); }
        if (!invoke) { setNotice(demo ? '只读演示 · 紧凑入口设置仅在本次预览生效' : preview ? '浏览器预览 · 只读模拟数据' : '浏览器预览'); setPreviewFailure(false); }
        else setNotice('');
        initialized = true; refreshRequired = false; setLoaded(true); setFramesReady(true); setRefreshError('');
      } catch (error) { if (!stopped && activity.isActive() && lifecycleGeneration === activity.generation() && sequence === request) { const message = error instanceof Error ? error.message : String(error); setNotice(message); if (invoke || resume) setRefreshError(message); if (!invoke && previewParam !== null) setPreviewFailure(true); } }
    }
    const start = () => { if (stopped || !activity.isActive()) return; void saveTail.current.catch(() => {}).then(() => { if (!stopped) void load(); }); if (interval === undefined) interval = window.setInterval(() => { void load(); }, 15000); };
    const unsubscribe = activity.subscribe(active => { request++; refreshRequired = true; clearInterval(interval); interval = undefined; if (active) start(); });
    // Returning to a visible document refreshes a still-present desktop canvas
    // immediately, without changing native activity or creating another timer.
    const visibility = () => { if (invoke && !document.hidden && activity.isActive()) void load(); };
    document.addEventListener('visibilitychange', visibility);
    refreshCanvas.current = () => { setRefreshError(''); if (activity.isActive()) start(); else void activity.probe(); };
    start();
    return () => { stopped = true; alive.current = false; request++; clearInterval(interval); unsubscribe(); document.removeEventListener('visibilitychange', visibility); document.body.classList.remove('preview'); };
  }, [invoke, preview, previewError, previewParam, demo]);
  useEffect(() => {
    const receive = (event: Event) => acceptPresentation((event as CustomEvent<unknown>).detail);
    const pin = (event: Event) => { const pinned = (event as CustomEvent<unknown>).detail; if (typeof pinned !== 'boolean') return; if (persisted.current) persisted.current = { ...persisted.current, pinned }; const next = { ...layoutRef.current, pinned }; layoutRef.current = next; setLayout(next); };
    const error = (event: Event) => { const message = (event as CustomEvent<unknown>).detail; if (typeof message === 'string') setNotice(message); };
    const reloaded = () => { refreshCanvas.current(); };
    window.addEventListener('flowhub:canvas-presentation', receive);
    window.addEventListener('flowhub:canvas-pinned', pin);
    window.addEventListener('flowhub:canvas-error', error);
    window.addEventListener('flowhub:plugins-reloaded', reloaded);
    return () => { window.removeEventListener('flowhub:canvas-presentation', receive); window.removeEventListener('flowhub:canvas-pinned', pin); window.removeEventListener('flowhub:canvas-error', error); window.removeEventListener('flowhub:plugins-reloaded', reloaded); };
  }, []);
  useEffect(() => {
    document.body.classList.toggle('canvas-compact-mode', presentation.collapsed);
    return () => document.body.classList.remove('canvas-compact-mode');
  }, [presentation.collapsed]);
  useEffect(() => { if (!loaded) return; fitted.current = ''; const frame = requestAnimationFrame(() => actions.current.fitSurface()); return () => cancelAnimationFrame(frame); }, [width, height, editor, boardAction, loaded, viewOnly, layoutLocked]);
  useEffect(() => {
    const receive = (value: unknown, fresh = false) => {
      if (!value || typeof value !== 'object') return;
      const target = value as ReturnTarget;
      if (typeof target.boardId !== 'string' || typeof target.cardId !== 'string') return;
      if (fresh) returnRevision.current++;
      returnTarget.current = target;
      if (loaded) { returnTarget.current = null; restoreReturn(target); }
    };
    const returned = (event: Event) => { delete host().__flowhubCanvasReturn; receive((event as CustomEvent<unknown>).detail, true); };
    window.addEventListener('flowhub:canvas-return', returned);
    const query = new URLSearchParams(location.search), boardId = query.get('boardId') || query.get('board'), cardId = query.get('cardId') || query.get('card');
    const globalTarget = host().__flowhubCanvasReturn;
    const pending = globalTarget || returnTarget.current || (boardId && cardId ? { boardId, cardId, invalid: query.get('returnInvalid') === '1', plugin: query.get('returnPlugin') || undefined, requestId: query.get('returnRequestId') || undefined } : null);
    delete host().__flowhubCanvasReturn;
    if (pending) receive(pending, Boolean(globalTarget));
    return () => window.removeEventListener('flowhub:canvas-return', returned);
  }, [loaded]);
  useLayoutEffect(() => {
    if (!loaded || !selected || selected.boardId !== layout.active) return;
    [...(canvas.current?.querySelectorAll<HTMLElement>('[data-id]') || [])].find(node => node.dataset.id === selected.cardId)?.focus();
  }, [loaded, selected, layout.active]);
  useEffect(() => {
    const change = (event: Event) => {
      const enabled = (event as CustomEvent<boolean>).detail;
      if (typeof enabled !== 'boolean') return;
      const field = event.type === 'flowhub:canvas-layout-locked' ? 'layoutLocked' : 'viewOnly';
      modeRevision.current[field]++; cancelGesture();
      const next = { ...layoutRef.current, [field]: enabled };
      layoutRef.current = next; setLayout(next); setMenu(null);
    };
    const changeGlass = (event: Event) => {
      const glass = (event as CustomEvent<unknown>).detail;
      if (typeof glass !== 'boolean') return;
      modeRevision.current.glass++;
      layoutRef.current = { ...layoutRef.current, glass };
      setLayout(layoutRef.current);
    };
    const changeTransparency = (event: Event) => {
      const glassTransparency = (event as CustomEvent<unknown>).detail;
      if (!validTransparency(glassTransparency)) return;
      modeRevision.current.glassTransparency++;
      layoutRef.current = { ...layoutRef.current, glassTransparency };
      setLayout(layoutRef.current);
    };
    const changeAppearance = (event: Event) => {
      const detail = (event as CustomEvent<{ mode?: unknown; resolved?: unknown }>).detail;
      if (!detail || !validGlassAppearance(detail.mode)) return;
      modeRevision.current.glassAppearance++;
      layoutRef.current = { ...layoutRef.current, glassAppearance: detail.mode };
      setLayout(layoutRef.current);
      if (detail.resolved === 'dark' || detail.resolved === 'light-silver' || detail.resolved === 'follow') {
        setResolvedAppearance(detail.resolved);
      } else {
        setResolvedAppearance(resolveWidgetAppearanceFallback(detail.mode));
      }
    };
    const changeStyle = (event: Event) => {
      const glassStyle = (event as CustomEvent<unknown>).detail;
      if (!validGlassStyle(glassStyle)) return;
      modeRevision.current.glassStyle++;
      layoutRef.current = { ...layoutRef.current, glassStyle };
      setLayout(layoutRef.current);
    };
    window.addEventListener('flowhub:canvas-transparency', changeTransparency);
    window.addEventListener('flowhub:canvas-appearance', changeAppearance);
    window.addEventListener('flowhub:canvas-style', changeStyle);
    window.addEventListener('flowhub:canvas-glass', changeGlass);
    window.addEventListener('flowhub:canvas-view-only', change);
    window.addEventListener('flowhub:canvas-layout-locked', change);
    return () => {
      window.removeEventListener('flowhub:canvas-transparency', changeTransparency);
      window.removeEventListener('flowhub:canvas-appearance', changeAppearance);
      window.removeEventListener('flowhub:canvas-style', changeStyle);
      window.removeEventListener('flowhub:canvas-glass', changeGlass);
      window.removeEventListener('flowhub:canvas-view-only', change);
      window.removeEventListener('flowhub:canvas-layout-locked', change);
    };
  }, []);

  // One native cursor poll owns surface exit and menu tracking, including iframe crossings.
  useEffect(() => {
    if (presentation.collapsed) return;
    let stopped = !activity.isActive(), timer: ReturnType<typeof setTimeout> | undefined, leaveTimer: ReturnType<typeof setTimeout> | undefined, revision = 0, pollEpoch = 0;
    const cancelLeave = () => { clearTimeout(leaveTimer); leaveTimer = undefined; };
    const close = () => { cancelLeave(); setMenu(null); };
    function trackMenu(x: number, y: number) {
      const active = current.current.menu; if (!active?.pointer) return;
      const card = [...(canvas.current?.querySelectorAll<HTMLElement>('[data-id]') || [])].find(node => node.dataset.id === active.card?.id);
      const contains = (node?: HTMLElement | null) => { if (!node?.isConnected) return false; const r = node.getBoundingClientRect(); return x >= r.left && x < r.right && y >= r.top && y < r.bottom; };
      if (contains(menuNode.current) || contains(card)) cancelLeave();
      else if (!leaveTimer) leaveTimer = setTimeout(() => { leaveTimer = undefined; if (current.current.menu === active) close(); }, 180);
    }
    function track(x: number, y: number, frontmost = true) {
      // macOS can deliver a right-click without activating the application.
      // An explicitly opened pointer menu owns the interaction until cursor
      // exit, outside input or blur dismisses it; app activation is not required.
      const interacting = current.current.menu?.pointer === true;
      const inside = (frontmost || interacting) && x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
      setInactive(!inside);
      if (!inside) close();
      trackMenu(x, y);
    }
    async function poll() {
      const generation = revision, owner = pollEpoch;
      try { const p = await invoke!<Point & { frontmost?: boolean }>('plugin_canvas_api', { action: 'cursor', payload: {} }); if (!stopped && owner === pollEpoch && generation === revision) track(p.x, p.y, p.frontmost !== false); } catch { /* A closing window may reject cursor IPC. */ }
      if (!stopped && owner === pollEpoch) timer = setTimeout(poll, 150);
    }
    const move = (event: PointerEvent | MouseEvent) => { if (stopped) return; revision++; track(event.clientX, event.clientY); };
    const down = (event: PointerEvent) => { if (!menuNode.current?.contains(event.target as Node) && !(current.current.menu?.kind === 'toolbar' && moreButton()?.contains(event.target as Node))) close(); };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented && !isComposingKey(event) && current.current.menu) { event.preventDefault(); cancelLeave(); closeMenu(true); } };
    const leave = () => { close(); if (!invoke) { revision++; track(-1, -1); } };
    const hide = () => { stopped = true; revision++; pollEpoch++; clearTimeout(timer); close(); };
    const show = () => { if (stopped && activity.isActive()) { stopped = false; if (invoke) void poll(); } };
    const unsubscribe = activity.subscribe(active => { if (active) show(); else hide(); });
    const visibility = () => { if (document.hidden) close(); };
    const blur = (event: FocusEvent) => { if (!(event.relatedTarget instanceof Node) || !document.contains(event.relatedTarget)) close(); };
    const focus = (event: FocusEvent) => { const node = event.target as Element, owner = current.current.menu?.card?.id; if (!menuNode.current?.contains(node) && !(current.current.menu?.kind === 'toolbar' && moreButton()?.contains(node)) && (!owner || node.closest?.('[data-id]')?.getAttribute('data-id') !== owner)) close(); };
    const scroll = (event: Event) => { if (!menuNode.current?.contains(event.target as Node)) close(); };
    document.addEventListener('pointermove', move, true); document.addEventListener('mousemove', move, true);
    document.addEventListener('contextmenu', move, true);
    document.addEventListener('pointerdown', down, true); document.addEventListener('keydown', key);
    document.documentElement.addEventListener('pointerleave', leave);
    document.addEventListener('visibilitychange', visibility); document.addEventListener('focusin', focus); document.addEventListener('scroll', scroll, true);
    window.addEventListener('blur', blur);
    if (invoke && !stopped) void poll();
    return () => {
      stopped = true; clearTimeout(timer); cancelLeave();
      document.removeEventListener('pointermove', move, true); document.removeEventListener('mousemove', move, true);
      document.removeEventListener('contextmenu', move, true);
      document.removeEventListener('pointerdown', down, true); document.removeEventListener('keydown', key);
      document.documentElement.removeEventListener('pointerleave', leave);
      document.removeEventListener('visibilitychange', visibility); document.removeEventListener('focusin', focus); document.removeEventListener('scroll', scroll, true);
      window.removeEventListener('blur', blur); unsubscribe();
    };
  }, [invoke, presentation.collapsed]);
  useLayoutEffect(() => {
    const node = menuNode.current;
    if (!menu || !node) return;
    const position = () => {
      const { width, height } = node.getBoundingClientRect(), anchor = menu.kind === 'toolbar' ? moreButton()?.getBoundingClientRect() : null;
      node.style.left = `${Math.max(8, Math.min(anchor?.left ?? menu.x, innerWidth - width - 8))}px`;
      const top = anchor ? Math.max(anchor.bottom, toolbar.current?.getBoundingClientRect().bottom ?? 0) + 6 : menu.y;
      node.style.top = `${Math.max(8, Math.min(top, innerHeight - height - 8))}px`;
    };
    position();
    const actions = node.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
    (node.querySelector<HTMLElement>('input[type="range"]:not(:disabled)') ?? actions[menu.lastItem && !menu.glassPanel ? actions.length - 1 : 0])?.focus();
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(position);
    resize?.observe(node);
    window.addEventListener('resize', position);
    return () => { resize?.disconnect(); window.removeEventListener('resize', position); };
  }, [menu]);

  function start(event: ReactPointerEvent<HTMLElement>, card: Card) {
    if (modePending.current || layoutRef.current.viewOnly || layoutRef.current.layoutLocked || event.button !== 0) return;
    const target = event.target as Element, resize = !!target.closest('[data-resize]');
    if (!resize && target.closest(CARD_CONTROL_SELECTOR)) return;
    if (!resize && event.currentTarget.dataset.builtin && !target.closest('.widget-hit')) return;
    const node = event.currentTarget;
    gesture.current = { id: card.id, pointer: event.pointerId, node, resize, origin: { x: event.clientX, y: event.clientY }, left: card.x || 0, top: card.y || 0, width: card.width!, height: card.height!, moved: false, target: null, grown: 0 };
    setGestureActive(true);
    node.setPointerCapture(event.pointerId); event.preventDefault();
  }
  function move(event: ReactPointerEvent<HTMLElement>) {
    const g = gesture.current; if (!g || g.pointer !== event.pointerId) return;
    const dx = event.clientX - g.origin.x, dy = event.clientY - g.origin.y;
    if (Math.abs(dx) + Math.abs(dy) < 4 && !g.moved) return;
    g.moved = true;
    const cards = layoutRef.current.boards.find(board => board.id === layoutRef.current.active)!.cards;
    if (g.resize) {
      const min = minimum(cards.find(card => card.id === g.id)!, sourcesRef.current);
      g.node.style.width = `${Math.round(Math.max(min.width, Math.min(1600, g.width + dx)))}px`;
      g.node.style.height = `${Math.round(Math.max(min.height, Math.min(1200, g.height + dy)))}px`;
    } else {
      g.node.classList.add('moving'); g.wanted = { x: Math.max(0, g.left + dx), y: Math.max(0, g.top + dy) };
      g.node.style.left = `${g.wanted.x}px`; g.node.style.top = `${g.wanted.y}px`;
      const rect = canvas.current!.getBoundingClientRect();
      g.target = host().WidgetLayout.swapTarget(cards, g.id, { x: event.clientX - rect.left, y: event.clientY - rect.top });
      canvas.current!.querySelectorAll<HTMLElement>('[data-id]').forEach(node => node.classList.toggle('swap-target', node.dataset.id === g.target));
      if (invoke && Date.now() - g.grown > 150 && (event.clientX > innerWidth - 40 || event.clientY > innerHeight - 40)) {
        g.grown = Date.now(); fitted.current = '';
        void api('fit', { width: innerWidth + (event.clientX > innerWidth - 40 ? 160 : 0), height: innerHeight + (event.clientY > innerHeight - 40 ? 140 : 0) }).catch(() => {});
      }
    }
  }
  function finish(event: ReactPointerEvent<HTMLElement>, cancel = false) {
    const g = gesture.current; if (!g || g.pointer !== event.pointerId) return;
    gesture.current = null;
    setGestureActive(false);
    const resized = { width: parseInt(g.node.style.width), height: parseInt(g.node.style.height) };
    // Restore transient styles before React's committed geometry takes ownership.
    Object.assign(g.node.style, { left: `${g.left}px`, top: `${g.top}px`, width: `${g.width}px`, height: `${g.height}px` });
    g.node.classList.remove('moving'); canvas.current?.querySelectorAll('.swap-target').forEach(node => node.classList.remove('swap-target'));
    if (g.node.hasPointerCapture(event.pointerId)) g.node.releasePointerCapture(event.pointerId);
    if (g.moved) suppressClick.current = Date.now() + 150;
    if (!cancel && g.moved) {
      if (g.resize) changeCards(cards => Object.assign(cards.find(card => card.id === g.id)!, resized));
      else commit(() => {}, g.id, g.wanted, g.target);
    }
    fitted.current = ''; requestAnimationFrame(() => actions.current.fitSurface());
  }
  const context = (card: Card | undefined, x: number, y: number, pointer = true) => setMenu({ kind: 'context', card, x, y, pointer });
  const openMore = (lastItem = false) => {
    const rect = moreButton()?.getBoundingClientRect();
    if (rect && loaded && !viewOnly) setMenu({ kind: 'toolbar', x: rect.left, y: rect.bottom + 4, pointer: false, lastItem });
  };
  return <div className="fh-canvas-app" data-glass={glass} data-theme={effectiveAppearance === 'dark' ? 'dark' : effectiveAppearance === 'light-silver' ? 'light' : undefined} data-fh-widget-appearance={effectiveAppearance !== 'follow' ? effectiveAppearance : undefined} data-view-only={viewOnly} data-layout-locked={layoutLocked} data-compact={presentation.collapsed} data-presentation-active={activity.active}>
    {presentation.collapsed ? <><CompactBar layout={layout} sources={sources} presentation={presentation} busy={compactBusy} native={Boolean(invoke)} demo={demo}
      refreshError={refreshError} onRetry={() => refreshCanvas.current()}
      onFavorite={async target => {
        const expanded = await changeCompact('setCompact', { collapsed: false });
        if (expanded && alive.current && !presentationRef.current.collapsed) restoreReturn(target);
      }}
      onExpand={() => { void changeCompact('setCompact', { collapsed: false }); }}
      onDrag={() => { if (invoke) void api('drag').catch(error => setNotice(String(error))); }}
      onMore={() => { if (invoke) void api('compactMenu').catch(error => setNotice(`无法打开状态条菜单：${String(error)}`)); }} />
      {notice && invoke ? <p role="status" className="compact-notice">{notice}</p> : null}</> : <>
    <header ref={toolbar} aria-label="桌面组件工具栏" className={`canvas-toolbar flex flex-wrap items-center ${inactive ? 'surface-inactive' : ''}`} inert={inactive || viewOnly}
      onMouseDown={event => {
        if (event.button !== 0 || !invoke) return;
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest('button,input,select,textarea,a,[role="button"],[data-slot="select-trigger"]')) return;
        void api('drag').catch(error => setNotice(String(error)));
      }}>
      <Button id="dragSurface" className="brand" variant="ghost" size="icon" aria-label="拖动桌面组件区域" disabled={!invoke} onMouseDown={event => { if (event.button === 0 && invoke) void api('drag').catch(error => setNotice(String(error))); }}><GripVerticalIcon aria-hidden="true" /></Button>
      <Select id="boards" label="切换组件布局" popupClassName="canvas-board-select-popup" value={layout.active}
        valueLabel={<><LayoutGrid aria-hidden="true"/><span className="truncate">{board.title}</span></>}
        disabled={!loaded || layoutLockBusy || viewOnlyBusy} options={layout.boards.map(board => ({ value: board.id, label: board.title }))} onChange={value => changePresentation(draft => { draft.active = value; })} />
      <span className="toolbar-divider" aria-hidden="true" />
      <ToolbarToggle id="canvas-pinned" label="置顶" icon={<Pin aria-hidden="true" />} checked={layout.pinned} disabled={!loaded || demo || compactBusy || layoutLockBusy || viewOnlyBusy} onChange={value => changePresentation(draft => { draft.pinned = value; })} />
      <ToolbarToggle id="canvas-layout-locked" label="锁定布局" icon={layoutLocked ? <Lock aria-hidden="true" /> : <LockOpen aria-hidden="true" />} checked={layoutLocked} disabled={!loaded || demo || compactBusy || layoutLockBusy || viewOnlyBusy} onChange={value => { void changeLayoutLocked(value); }} />
      <ToolbarToggle id="canvas-view-only" label="仅查看桌面组件" icon={<Eye aria-hidden="true" />} checked={viewOnly} disabled={!loaded || !invoke || viewOnlyBusy || layoutLockBusy} onChange={value => { void changeViewOnly(value); }} />
      <Button id="add" aria-label="添加组件" className="primary" disabled={!loaded || editingDisabled || board.cards.length >= 32} onClick={() => add()}><Plus aria-hidden="true" /><span>添加</span></Button>
      <span className="toolbar-divider" aria-hidden="true" />
      {presentation.enabled && !viewOnly ? <Tooltip content="收起为状态条"><Button id="collapseCanvas" variant="ghost" aria-label="收起为状态条" disabled={!loaded || compactBusy || layoutLockBusy || viewOnlyBusy} onClick={() => { void changeCompact('setCompact', { collapsed: true }); }}><Minimize2 aria-hidden="true" /></Button></Tooltip> : null}
      <Button id="canvasMore" variant="ghost" aria-label="更多" aria-haspopup="menu" aria-expanded={menu?.kind === 'toolbar'} aria-controls={menu?.kind === 'toolbar' ? 'canvasMenu' : undefined} disabled={!loaded} onClick={() => { if (menu?.kind === 'toolbar') closeMenu(true); else openMore(); }} onKeyDown={event => {
        if (event.defaultPrevented || isComposingKey(event.nativeEvent)) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); openMore(event.key === 'ArrowUp'); }
      }}><Ellipsis aria-hidden="true" /></Button>
      <Tooltip content="关闭组件区域"><Button id="closeSurface" variant="ghost" size="icon-sm" aria-label="关闭组件区域" disabled={!invoke} onClick={() => { if (invoke) void api('close').catch(error => setNotice(String(error))); }}><XIcon aria-hidden="true" /></Button></Tooltip>
    </header>
    {viewOnly && presentation.enabled ? <Button id="collapseCanvas" className="canvas-view-only-compact" disabled={compactBusy || layoutLockBusy || viewOnlyBusy} onClick={() => { void changeCompact('setCompact', { collapsed: true }); }}>收起为状态条</Button> : null}
    <p id="notice" role="status">{notice}</p>
    {refreshError ? <div className="canvas-refresh-error" role="alert"><span>组件更新失败，已保存布局与编辑草稿已保留。</span><Button onClick={() => refreshCanvas.current()}>重试更新组件</Button></div> : null}
    {openingDetail ? <p className="canvas-detail-loading" role="status">正在打开详情…</p> : null}
    {detailFailure ? <div className="canvas-detail-failure" role="alert"><p>{detailFailure.message}</p><Button disabled={openingDetail} onClick={() => {
      const card = layoutRef.current.boards.find(board => board.id === detailFailure.boardId)?.cards.find(card => card.id === detailFailure.cardId);
      if (card) void openCard(card, detailFailure.selection, detailFailure.boardId); else setDetailFailure({ ...detailFailure, message: '原组件已移除，请返回画布选择其他组件。' });
    }}>重试打开详情</Button><Button onClick={() => { setDetailFailure(null); restoreReturn(detailFailure); }}>返回画布</Button></div> : null}
    {previewFailure ? <a className="canvas-preview-return" href="plugin-canvas.html">返回画布预览</a> : null}
    {!invoke && document.documentElement.hasAttribute('data-widget-studio') && <div className="mb-3 w-64"><AppearancePicker /></div>}
    <main ref={canvas} id="canvas" aria-label="插件画布" aria-description={glass ? `玻璃质感，背景透明度 ${transparency}%` : undefined} className="relative" style={{ width, height }} onDragStart={event => event.preventDefault()} onContextMenu={event => {
      if (viewOnly && !(event.target as Element).closest('[data-id]')) { event.preventDefault(); context(undefined, event.clientX, event.clientY); }
    }}>
      {board.cards.map(card => {
        const source = sources.find(source => source.id === card.plugin), title = card.title || source?.title || card.plugin, interactive = Boolean(source?.builtin || source?.widget?.interactive), hasDetail = Boolean(source?.widget?.detail || (source?.builtin && invoke));
        const foldable = !demo && source?.widget?.presentation?.foldViews?.includes(String(cardConfig(card).view ?? ''));
        const foldKey = board.id + ':' + card.id;
        const collapsed = foldable && !!folded[foldKey] && !viewOnly;
        return <article key={`${board.id}:${card.id}`} data-id={card.id} data-builtin={source?.builtin} data-selected={selected?.boardId === board.id && selected.cardId === card.id} tabIndex={0} className={`canvas-card absolute overflow-hidden ${interactive ? 'interactive' : ''} ${hasDetail ? 'has-detail' : ''}`} aria-label={`${title}，${viewOnly ? '仅查看，右键可退出' : hasDetail ? layoutLocked ? '布局已锁定，点击打开详情' : interactive ? '顶部拖动或右键编辑，列表可操作' : '点击打开详情，右键编辑' : layoutLocked ? '布局已锁定' : source?.builtin ? '顶部拖动或右键编辑' : '右键编辑组件'}`}
          data-foldable={foldable || undefined} data-folded={collapsed ? ((card.height || 0) <= 180 || (card.width || 0) <= 221 ? 'small' : 'regular') : undefined}
          style={{ left: card.x, top: card.y, width: card.width, height: card.height }}
          onPointerDown={event => start(event, card)} onPointerMove={move} onPointerUp={event => finish(event)} onPointerCancel={event => finish(event, true)} onLostPointerCapture={event => finish(event, true)}
          onClick={event => { if (viewOnly || Date.now() < suppressClick.current || (event.target as Element).closest(CARD_CONTROL_SELECTOR)) return; openCard(card); }}
          onContextMenu={event => { event.preventDefault(); context(card, event.clientX, event.clientY); }}
          onKeyDown={event => {
            if (event.target !== event.currentTarget) return;
            if (!viewOnly && event.key === 'Enter') { event.preventDefault(); openCard(card); }
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) { event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect(); context(card, rect.left + 20, rect.top + 20, false); }
          }}>
          {demo ? <div className="canvas-demo-card"><strong>{compactStatus(card, source).label}</strong><span>{compactStatus(card, source).metric}</span><span>只读演示</span></div> : source?.builtin === 'local-overview'
            ? <LocalOverview active={activity.active && framesReady} readOnly={viewOnly || viewOnlyBusy} canvas={{ boardId: board.id, cardId: card.id, title, config: card.config, height: card.height, waitForSave: () => saveTail.current }} />
            : source?.widget ? framesReady ? <WidgetSurface source={source} card={card} kind="card" overviewVisible={overviewVisible} invoke={invoke} preview={preview} inactive={viewOnly} activity={activity} glass={glass} transparency={transparency} appearance={effectiveAppearance}
            onContextMenu={(x, y) => {
              if (modalOpen() || layoutRef.current.active !== board.id) return;
              context(card, x, y);
            }}
            onConfigure={editingDisabled ? undefined : patch => configureCard(board.id, card, patch)}
            onNavigate={(action, selection) => { if (layoutRef.current.viewOnly) return; const current = layoutRef.current.boards.find(board => board.id === layoutRef.current.active)?.cards.find(item => item.id === card.id); if (current) { if (action === 'detail') actions.current.openCard(current, selection); else if (action === 'editor') actions.current.add(current); } }} /> : <div className="canvas-suspended-card" role="status">{activity.active ? refreshError ? '等待重试更新组件' : '正在恢复最新状态…' : '窗口未显示，组件已暂停'}</div> : <EmptyState>插件未启用或尚未提供组件页面 · 布局已保留</EmptyState>}
          <div className="widget-hit absolute" aria-hidden="true">{interactive ? '⠿' : ''}</div>
          {foldable && !viewOnly && <div className="fh-widget-tools">
            <Button variant="ghost" aria-expanded={!collapsed} aria-label={(collapsed ? '展开' : '收起') + title}
              onClick={() => setFolded(prev => ({ ...prev, [foldKey]: !collapsed }))}><ChevronDown /></Button>
            <Button variant="ghost" aria-label={title + '组件设置'} disabled={editingDisabled} onClick={() => add(card)}><SlidersHorizontal /></Button>
          </div>}
          <Button className="resize-handle absolute" data-resize aria-label="调整组件大小" disabled={editingDisabled} onKeyDown={event => {
            if (modePending.current || layoutRef.current.viewOnly || layoutRef.current.layoutLocked || isComposingKey(event.nativeEvent)) return;
            if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
            event.preventDefault(); event.stopPropagation(); const min = minimum(card, sources);
            changeCards(cards => { const current = cards.find(item => item.id === card.id)!; current.width = Math.max(min.width, Math.min(1600, current.width! + (event.key === 'ArrowRight' ? 10 : event.key === 'ArrowLeft' ? -10 : 0))); current.height = Math.max(min.height, Math.min(1200, current.height! + (event.key === 'ArrowDown' ? 10 : event.key === 'ArrowUp' ? -10 : 0))); });
          }}>⌟</Button>
        </article>;
      })}
      {loaded && !board.cards.length ? <Empty className="canvas-blank">
        <EmptyHeader><EmptyTitle>还没有组件</EmptyTitle><EmptyDescription>添加内置组件或已安装插件提供的组件。</EmptyDescription></EmptyHeader>
        <EmptyContent><Button className="primary w-full" disabled={editingDisabled} onClick={() => add()}>添加第一个组件</Button></EmptyContent>
      </Empty> : null}
    </main>
    {menu?.glassPanel ? <div id="canvasMenu" ref={menuNode} className="canvas-glass-panel fixed grid" role="dialog" aria-label="玻璃质感" style={{ left: menu.x, top: menu.y }}>
      <div className="flex items-center gap-2">
        <Button size="icon-sm" variant="ghost" aria-label="返回更多操作" onClick={() => openMore()}><ChevronLeft aria-hidden="true" /></Button>
        <label htmlFor="canvas-glass" className="flex-1 font-semibold">玻璃质感</label>
        <Switch id="canvas-glass" label="玻璃质感" checked={layout.glass === true} disabled={glassBusy || !invoke || demo} onChange={enabled => void changeGlassMode(enabled)} />
      </div>
      <span className="canvas-appearance-label">全局外观</span>
      <AppearancePicker />
      {layout.glass && <GlassStyle showLabel value={glassStyle} invoke={invoke} disabled={glassBusy || !invoke || demo} onError={setNotice} />}
      {layout.glass && <GlassTransparency showLabel value={transparency} invoke={invoke} disabled={glassBusy || !invoke || demo} onError={setNotice} />}
      {layout.glass && <GlassAppearance showLabel value={glassAppearance} invoke={invoke} disabled={glassBusy || !invoke || demo} onError={setNotice} />}
    </div> : menu ? <div id="canvasMenu" ref={menuNode} className={`canvas-menu fixed grid ${menu.kind === 'toolbar' ? 'canvas-toolbar-menu' : ''}`} role="menu" aria-label={menu.kind === 'toolbar' ? '布局与桌面组件操作' : '组件操作'} style={{ left: menu.x, top: menu.y }} onKeyDown={event => {
      if (isComposingKey(event.nativeEvent) || event.defaultPrevented) return;
      if (event.key === 'Tab') { closeMenu(true); return; }
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')], index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) { event.preventDefault(); buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus(); }
    }}>
      {menu.kind === 'toolbar' ? <>
        <Button id="newBoard" variant="ghost" size="sm" role="menuitem" disabled={!loaded || editingDisabled || layout.boards.length >= 12} onClick={() => { closeMenu(true); setBoardAction('new'); }}>新建布局</Button>
        <Button id="rename" variant="ghost" size="sm" role="menuitem" disabled={!loaded || editingDisabled} onClick={() => { closeMenu(true); setBoardAction('rename'); }}>重命名布局</Button>
        <Button id="removeBoard" variant="ghost" size="sm" role="menuitem" disabled={!loaded || editingDisabled || layout.boards.length < 2} onClick={() => { closeMenu(true); setBoardAction('delete'); }}>删除布局</Button>
        <div className="canvas-menu-separator" role="separator" />
        <Button variant="ghost" size="sm" role="menuitem" aria-haspopup="dialog" disabled={!invoke || demo} onClick={() => setMenu({ ...menu, glassPanel: true })}>
          玻璃质感<span className="ml-auto tabular-nums fh-muted">{layout.glass ? transparency + '%' : '关'}</span><ChevronRight aria-hidden="true" />
        </Button>
        <Button variant="ghost" size="sm" role="menuitem" disabled={compactBusy} onClick={() => { closeMenu(true); setCompactError(''); setCompactSettings(true); }}>紧凑状态条</Button>
        <div className="canvas-menu-separator" role="separator" />
      </> : null}
      {menuCard ? <>
        {sources.some(source => source.id === menuCard.plugin && (source.widget?.detail || (source.builtin && invoke))) ? <Button variant="ghost" size="sm" role="menuitem" onClick={() => { setMenu(null); void openCard(menuCard); }}>打开详情</Button> : null}
        <Button variant="ghost" size="sm" role="menuitem" disabled={editingDisabled} onClick={() => add(menuCard)}>编辑组件</Button>
      </> : null}
      <Button id={menu.kind === 'toolbar' ? 'recenterCanvas' : undefined} variant="ghost" size="sm" role="menuitem" disabled={!invoke || demo} onClick={() => { closeMenu(true); if (invoke) void api('recenter').catch(error => setNotice(String(error))); }}>回到屏幕内</Button>
      <Button id={menu.kind === 'toolbar' ? 'canvasSettings' : undefined} variant="ghost" size="sm" role="menuitem" disabled={menu.kind === 'toolbar' && !invoke} onClick={() => { closeMenu(); if (invoke) void api('settings').catch(error => setNotice(String(error))); }}>桌面组件设置</Button>
      {menuCard ? <Button variant="ghost" size="sm" role="menuitem" disabled={editingDisabled} onClick={() => commit(draft => { const board = draft.boards.find(board => board.id === draft.active)!; board.cards = board.cards.filter(card => card.id !== menuCard.id); })}>移除组件</Button> : null}
      {viewOnly ? <Button variant="ghost" size="sm" role="menuitem" disabled={!invoke || viewOnlyBusy} onClick={() => { setMenu(null); void changeViewOnly(false); }}>{viewOnlyBusy ? '正在退出…' : '退出仅查看状态'}</Button> : null}
    </div> : null}
    </>}
    {editor ? <EditorDialog locked={viewOnly || layoutLocked} glass={glass} transparency={transparency} overviewVisible={overviewVisible} editor={editor} sources={sources} invoke={invoke} preview={preview} onClose={() => setEditor(null)} onSave={async (plugin, title, config) => {
      const target = layoutRef.current.boards.find(board => board.id === editor.boardId);
      if (!target || target.id !== layoutRef.current.active) throw Error('原布局已变更');
      if (editor.card && !target.cards.some(card => card.id === editor.card!.id && card.plugin === editor.card!.plugin)) throw Error('原组件已变更');
      if (!editor.card && target.cards.length >= 32) throw Error('每个布局最多 32 个组件');
      const written = commit(draft => {
        const board = draft.boards.find(board => board.id === editor.boardId)!;
        const previous = board.cards.find(card => card.id === editor.card?.id);
        const size = sources.find(item => item.id === plugin)?.widget?.presentation?.standardSize;
        const standard = size && (previous?.plugin !== plugin || config.useStandardSize === true);
        const saved = { ...config };
        if (size) delete saved.useStandardSize;
        const next = { id: editor.card?.id || crypto.randomUUID(), plugin, title, config: saved, view: 'widget',
          size: previous?.size || 'medium' as const, ...(standard ? { width: size[0], height: size[1] } : {}) };
        if (previous) Object.assign(previous, next); else board.cards.push(next);
      }, undefined, undefined, undefined, 'editor');
      if (!await written) throw Error('组件未能保存，修改已保留，请重试。');
    }} /> : null}
    {boardAction && <BoardDialog action={boardAction} board={board} locked={viewOnly || layoutLocked}
      onClose={() => setBoardAction(null)} onSave={async title => {
        const id = crypto.randomUUID();
        const result = await commit(draft => {
          if (draft.active !== board.id) throw Error('布局已切换');
          if (boardAction === 'new') {
            if (draft.boards.length >= 12) throw Error('最多 12 个布局');
            draft.boards.push({ id, title, cards: [] });
            draft.active = id;
          } else if (boardAction === 'rename') draft.boards.find(item => item.id === board.id)!.title = title;
          else {
            if (draft.boards.length < 2) throw Error('必须保留一个布局');
            draft.boards = draft.boards.filter(item => item.id !== board.id);
            draft.active = draft.boards[0].id;
          }
        }, undefined, undefined, undefined, 'editor');
        return result === true;
      }} />}
    {compactSettings ? <CompactSettings layout={layout} sources={sources} presentation={presentation} busy={compactBusy} notice={compactError} onClose={() => setCompactSettings(false)} onSave={(enabled, favorites) => { void changeCompact('configureCompact', { enabled, favorites }).then(saved => { if (saved) setCompactSettings(false); }); }} /> : null}
  </div>;
}
