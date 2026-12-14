import { ChevronDown, ChevronUp } from 'lucide-react';
import { Button } from '../shared/ui';
import { Checkbox } from '../components/ui/checkbox';
import { Switch } from '../shared/controls';
import { overviewMetrics, overviewOptions } from '../surfaces/overview-options';
import type { Config } from './model';

export function OverviewOptions({ config, change }: { config: Config; change(next: Config): void }) {
  const options = overviewOptions(config);
  const { metricOrder, hiddenMetrics } = options;
  const visible = metricOrder.filter(id => !hiddenMetrics.includes(id));
  return <div className="overview-options">
    <fieldset>
      <legend>显示区域</legend>
      {([['showDock', '显示器与 Dock'], ['showStatus', '内存压力、交换与更新时间']] as const).map(([key, label]) =>
        <label className="overview-option" key={key}>{label}
          <Switch label={label} checked={options[key]} onChange={value => change({ ...options, [key]: value })} />
        </label>)}
    </fieldset>
    <fieldset>
      <legend>资源指标</legend>
      <p>按从左到右的顺序显示，至少保留一项。</p>
      {metricOrder.map(id => {
        const label = overviewMetrics.find(item => item.id === id)!.label;
        const selected = visible.includes(id);
        return <div key={id} className="overview-option" data-selected={selected}>
          <label><Checkbox aria-label={label} checked={selected} disabled={selected && visible.length === 1}
            onCheckedChange={checked => change({ ...options, hiddenMetrics: checked ? hiddenMetrics.filter(key => key !== id) : [...hiddenMetrics, id] })} />{label}</label>
          {selected && ([-1, 1] as const).map(step => {
            const target = visible[visible.indexOf(id) + step];
            const action = (step < 0 ? '上移' : '下移') + label;
            return <Button key={step} variant="ghost" size="icon-sm" aria-label={action} title={action} disabled={!target}
              onClick={() => change({ ...options, metricOrder: metricOrder.map(key => key === id ? target : key === target ? id : key) })}>
              {step < 0 ? <ChevronUp /> : <ChevronDown />}
            </Button>;
          })}
        </div>;
      })}
    </fieldset>
  </div>;
}
