import { useRef, useState } from 'react';
import { Button, Dialog, Input } from '../shared/ui';
import { useDraftClose } from '../shared/useDraftClose';
import { Field, FieldLabel } from '../components/ui/field';
import type { Board } from './model';

export type BoardAction = 'new' | 'rename' | 'delete';

export function BoardDialog({ action, board, locked, onSave, onClose }: {
  action: BoardAction; board: Board; locked: boolean;
  onSave(title: string): Promise<boolean>; onClose(): void;
}) {
  const deleting = action === 'delete';
  const initial = action === 'rename' ? board.title : '';
  const [name, setName] = useState(initial);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const { request, confirmation } = useDraftClose(name.trim() !== initial.trim(), busy);
  const close = () => request(onClose);
  async function submit() {
    if (locked || writing.current || confirmation || (!deleting && !name.trim())) return;
    writing.current = true;
    setBusy(true);
    setError('');
    try {
      if (await onSave(name.trim())) onClose();
      else setError('布局未保存，请重试。');
    } catch (reason) { setError(String(reason)); }
    finally { writing.current = false; setBusy(false); }
  }
  return <Dialog className="canvas-board-dialog" title={deleting ? '删除此布局？' : action === 'new' ? '新建布局' : '重命名布局'}
    busy={busy} notice={locked ? '当前不可编辑，请在设置中解除锁定或退出仅查看模式。' : error} onClose={close}>
    <form className="grid gap-3" id="nameForm" onSubmit={event => { event.preventDefault(); void submit(); }}>
      {deleting ? <p>将移除「<strong>{board.title}</strong>」及其中的 {board.cards.length} 个组件。<br />插件配置会保留。</p> :
        <Field>
          <FieldLabel htmlFor="boardName">布局名称</FieldLabel>
          <Input id="boardName" autoFocus required maxLength={40} disabled={busy || locked} value={name} onChange={event => setName(event.target.value)} />
        </Field>}
      <div className="canvas-board-actions">
        <Button data-fh-cancel={deleting || undefined} variant="ghost" disabled={busy} onClick={close}>取消</Button>
        <Button type="submit" id={deleting ? 'confirmDelete' : undefined} variant={deleting ? 'destructive' : 'default'}
          disabled={busy || locked || (!deleting && !name.trim())}>{busy ? '保存中…' : deleting ? '删除布局' : '保存'}</Button>
      </div>
    </form>
    {confirmation}
  </Dialog>;
}
