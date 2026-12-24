import { useState } from 'react';
import { moveWithFocus, orderKey, orderShortcuts } from '../shared/order';
import { useListDrag } from '../shared/useListDrag';
import { ChevronDown, ChevronUp, GripVerticalIcon } from 'lucide-react';
import { Button } from '../shared/ui';
import { Checkbox } from '../components/ui/checkbox';
import { Switch } from '../shared/controls';
import { overviewMetrics, overviewOptions } from '../surfaces/overview-options';
import type { Config } from './model';

export function OverviewOptions({ config, change }: { config: Config; change(next: Config): void }) {
  const options = overviewOptions(config);
  const { metricOrder, hiddenMetrics } = options;
  const visible = metricOrder.filter(id => !hiddenMetrics.includes(id));
  const [notice, setNotice] = useState('');
  function move(id: string, index: number) {
    const from = visible.findIndex(key => key === id);
    if (from < 0 || index < 0 || index >= visible.length || from === index) return;
    const next = [...visible];
    next.splice(index, 0, next.splice(from, 1)[0]);
    // Keep hidden slots in place when reordering the visible metrics.
    let position = 0;
    change({ ...options, metricOrder: metricOrder.map(key => hiddenMetrics.includes(key) ? key : next[position++]) });
    setNotice(`${overviewMetrics.find(item => item.id === id)?.label}已移至第 ${index + 1} 位`);
  }
  const { beginDrag, dropTarget } = useListDrag(visible, move);
  return <div className="overview-options">
    <fieldset>
      <legend>显示区域</legend>
      {([['showDock', '显示器与 Dock'], ['showStatus', '内存压力、交换与更新时间'], ['showAudio', '音量与音频设备']] as const).map(([key, label]) =>
        <label className="overview-option" key={key}>{label}
          <Switch label={label} checked={options[key]} onChange={value => change({ ...options, [key]: value })} />
        </label>)}
    </fieldset>
    <fieldset data-order-list="">
      <legend>资源指标</legend>
      <p>拖动调整显示顺序，至少保留一项。</p>
      <span role="status" className="sr-only">{notice}</span>
      {metricOrder.map(id => {
        const label = overviewMetrics.find(item => item.id === id)!.label;
        const selected = visible.includes(id);
        const index = visible.indexOf(id);
        return <div key={id} className="overview-option" data-selected={selected}
          data-source={selected ? id : undefined} data-drop-position={dropTarget?.id === id ? dropTarget.position : undefined}>
          {selected && visible.length > 1 ? <Button type="button" variant="ghost" size="icon-sm" className="settings-search-grip"
            aria-label={`调整${label}顺序`} aria-keyshortcuts={orderShortcuts}
            aria-description="拖动排序，方向键移动，Home 和 End 移到首尾"
            onPointerDown={event => beginDrag(id, event)}
            onKeyDown={event => orderKey(event, index, visible.length, to => move(id, to))}>
            <GripVerticalIcon aria-hidden="true" />
          </Button> : <span className="w-8" />}
          <label><Checkbox aria-label={label} checked={selected} disabled={selected && visible.length === 1}
            onCheckedChange={checked => change({ ...options, hiddenMetrics: checked ? hiddenMetrics.filter(key => key !== id) : [...hiddenMetrics, id] })} />{label}</label>
          {selected && ([-1, 1] as const).map(step => {
            const target = visible[index + step];
            const action = (step < 0 ? '上移' : '下移') + label;
            return <Button key={step} variant="ghost" size="icon-sm" aria-label={action} title={action} aria-disabled={!target}
              type="button" onClick={event => { if (target) moveWithFocus(event.currentTarget, () => move(id, index + step)); }}>
              {step < 0 ? <ChevronUp /> : <ChevronDown />}
            </Button>;
          })}
        </div>;
      })}
    </fieldset>
  </div>;
}
