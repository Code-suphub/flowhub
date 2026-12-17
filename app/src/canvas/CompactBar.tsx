import { useState } from 'react';
import { GripVertical, Maximize2, MoreHorizontal } from 'lucide-react';
import { useDraftClose } from '../shared/useDraftClose';
import { Button, Dialog } from '../shared/ui';
import { ActionMenu } from '../shared/ActionMenu';
import { Switch } from '../shared/controls';
import { Checkbox } from '../components/ui/checkbox';
import type { Layout, Source } from './model';
import { compactStatus, favoriteCards, favoriteKey, type Favorite, type Presentation } from './compact-model';

export function CompactBar({ layout, sources, presentation, busy, native, demo, onExpand, onFavorite, onDrag, onMore, refreshError, onRetry }: {
  layout: Layout; sources: Source[]; presentation: Presentation; busy: boolean; native: boolean; demo: boolean;
  onExpand(): void; onFavorite(target: Favorite): void; onDrag(): void; onMore(): void;
  refreshError?: string; onRetry?(): void;
}) {
  const favorites = favoriteCards(layout, presentation.favorites);
  return <section className="canvas-compact-bar" aria-label="紧凑状态条">
    <Button className="compact-icon" variant="ghost" aria-label="拖动状态条" disabled={!native || busy} onMouseDown={event => { if (event.button === 0) onDrag(); }}><GripVertical aria-hidden="true" /></Button>
    <div className="compact-favorites" role="list" aria-label="关注组件，可左右滚动查看更多" tabIndex={0}>
      {favorites.map(({ card, boardId, cardId, boardTitle }) => {
        const source = sources.find(source => source.id === card.plugin);
        const status = compactStatus(card, source), title = card.title || source?.title || card.plugin;
        const target = { boardId, cardId };
        return <div key={favoriteKey(target)} role="listitem" className="compact-favorite" data-status={status.status}>
          <Button className="compact-favorite-button" variant="ghost" size="sm" title={`在${boardTitle}中定位${title}`} disabled={busy} onClick={() => onFavorite(target)}>
            <span className="sr-only">在{boardTitle}中定位</span>
            <span className="compact-avatar" aria-hidden="true">{Array.from(title)[0]}</span>
            <span className="compact-favorite-copy"><strong>{title}</strong><span>{status.label}{status.metric !== '—' && status.metric !== '指标 —' ? ` · ${status.metric}` : ''}</span></span>
          </Button>
        </div>;
      })}
      {!favorites.length ? <span className="compact-empty">尚未关注组件，展开画布后在“更多”中选择</span> : null}
    </div>
    {demo ? <span className="compact-demo">演示</span> : null}
    {refreshError ? <><span role="alert" className="compact-refresh-error">更新失败 · 上次缓存</span><Button className="compact-retry" onClick={onRetry}>重试</Button></> : null}
    <Button id="expandCanvas" className="compact-icon" aria-label="展开画布" disabled={busy} onClick={onExpand}><Maximize2 aria-hidden="true" /></Button>
    {native ? <Button className="compact-icon" variant="ghost" aria-label="更多状态条操作" aria-haspopup="menu" disabled={busy} onClick={onMore}><MoreHorizontal aria-hidden="true" /></Button> : <ActionMenu label="更多状态条操作" icon={<MoreHorizontal aria-hidden="true" />} triggerClassName="compact-icon" popupClassName="compact-action-menu" items={[{ id: 'pinned', label: '置顶状态条', checked: layout.pinned, disabled: true }, { id: 'left', label: '贴左边', disabled: true }, { id: 'right', label: '贴右边', disabled: true }, { id: 'hide', label: '隐藏 · 从设置恢复', disabled: true }]} />}
  </section>;
}

export function CompactSettings({ layout, sources, presentation, busy, notice, onClose, onSave }: {
  layout: Layout; sources: Source[]; presentation: Presentation; busy: boolean; notice: string; onClose(): void; onSave(enabled: boolean, favorites: Favorite[]): void;
}) {
  const [enabled, setEnabled] = useState(presentation.enabled), [favorites, setFavorites] = useState<Favorite[]>(() => favoriteCards(layout, presentation.favorites).map(({ boardId, cardId }) => ({ boardId, cardId })));
  const initial = favoriteCards(layout, presentation.favorites).map(favoriteKey).sort();
  const changed = enabled !== presentation.enabled || JSON.stringify(favorites.map(favoriteKey).sort()) !== JSON.stringify(initial);
  const { request, confirmation } = useDraftClose(changed, busy);
  const close = () => request(onClose);
  return <Dialog title="紧凑状态条" busy={busy} notice={notice} onClose={close} className="canvas-compact-settings" fixedHeight
    footer={<div className="canvas-board-actions"><Button variant="ghost" disabled={busy} onClick={close}>取消</Button><Button className="primary" disabled={busy} onClick={() => onSave(enabled, favorites)}>{busy ? '保存中…' : '保存'}</Button></div>}>
    <label className="compact-option compact-enable">
      <span>启用紧凑入口<small id="compact-description">收起画布为状态条，沿用置顶设置。</small></span>
      <Switch label="启用紧凑入口" aria-describedby="compact-description" checked={enabled} disabled={busy} onChange={setEnabled} />
    </label>
    <div className="compact-choice-list" role="group" aria-label="选择关注组件">
      <div className="compact-choice-heading"><strong>关注组件</strong><span role="status">已选 {favorites.length} 项</span></div>
      {layout.boards.map(board => <section key={board.id}>
        <h3>{board.title}</h3>
        {board.cards.map(card => {
          const favorite = { boardId: board.id, cardId: card.id }, key = favoriteKey(favorite);
          const checked = favorites.some(item => favoriteKey(item) === key);
          const title = card.title || sources.find(source => source.id === card.plugin)?.title || card.plugin;
          return <label className="compact-option" key={key} data-selected={checked}>
            <span>{title}</span>
            <Checkbox aria-label={`关注${title}`} checked={checked} disabled={busy} onCheckedChange={value =>
              setFavorites(current => value === true ? [...current, favorite] : current.filter(item => favoriteKey(item) !== key))} />
          </label>;
        })}
        {!board.cards.length && <p>此布局暂无组件</p>}
      </section>)}
    </div>
    <details className="fh-disclosure"><summary>隐藏后如何恢复</summary><p>隐藏只影响当前窗口。可在设置中选择“打开桌面组件”，重启后仍按常驻设置显示。</p></details>
    {confirmation}
  </Dialog>;
}
