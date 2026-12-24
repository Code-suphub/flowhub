import { useEffect, useId, useRef, useState } from 'react';
import { ArrowUpRightIcon, MicIcon, MicOffIcon, Trash2Icon, Volume2Icon, VolumeXIcon } from 'lucide-react';
import { Toggle } from '@base-ui/react/toggle';
import { ToggleGroup } from '@base-ui/react/toggle-group';
import { Button } from '../shared/ui';
import { Select } from '../shared/controls';
import { formatTimestamp } from '../shared/time';

export type AudioKind = 'output' | 'input';
export type EventKind = AudioKind | 'dock';
export type EventTab = 'all' | EventKind;

export interface AudioDevice {
  id: number;
  uid: string;
  name: string;
  transport: string;
  isDefault: boolean;
  volumeSupported: boolean;
  muteSupported: boolean;
}

export interface AudioChannelState {
  device: AudioDevice | null;
  volume: number | null;
  muted: boolean | null;
  devices: AudioDevice[];
  error: string | null;
}

export interface AudioEvent {
  id: number;
  at: number;
  kind: EventKind;
  type: 'volume' | 'mute' | 'device' | 'deviceAdded' | 'deviceRemoved' | 'dockPosition' | 'dockAutoHide' | 'dockDisplay';
  deviceName: string;
  summary: string;
}

export interface AudioSnapshot {
  at: number;
  output: AudioChannelState;
  input: AudioChannelState;
  events: AudioEvent[];
  error: string | null;
}

const transportLabels: Record<string, string> = {
  'built-in': '内置',
  bluetooth: '蓝牙',
  usb: 'USB',
  hdmi: 'HDMI',
  displayport: 'DP',
  airplay: 'AirPlay',
  thunderbolt: '雷雳',
  virtual: '虚拟',
};

const eventTabs: { value: EventTab; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'output', label: '输出' },
  { value: 'input', label: '输入' },
  { value: 'dock', label: 'Dock' },
];

const kindBadges: Record<EventKind, string> = {
  output: '输出',
  input: '输入',
  dock: 'Dock',
};

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function percentLabel(volume: number | null, muted: boolean | null) {
  if (muted) return '静音';
  if (volume == null || !Number.isFinite(volume)) return '—';
  return `${Math.round(Math.min(1, Math.max(0, volume)) * 100)}%`;
}

/** 音量与音频设备控制区：支持输出/输入设备快捷切换、静音与音量滑块调节。 */
export function AudioOverview({
  audio,
  error,
  compact = false,
  disabled = false,
  onOpenEvents,
  onAction,
}: {
  audio?: AudioSnapshot;
  error?: string;
  compact?: boolean;
  disabled?: boolean;
  onOpenEvents?: () => void;
  onAction: (action: 'setAudioDevice' | 'setAudioVolume' | 'setAudioMute' | 'clearAudioEvents', params?: Record<string, unknown>) => Promise<void>;
}) {
  const id = useId();
  const [busyKind, setBusyKind] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [draftVolume, setDraftVolume] = useState<Partial<Record<AudioKind, number>>>({});
  const volumeTimers = useRef<Partial<Record<AudioKind, number>>>({});

  useEffect(() => () => {
    for (const timer of Object.values(volumeTimers.current)) {
      if (timer != null) window.clearTimeout(timer);
    }
  }, []);

  async function runAction(
    key: string,
    action: 'setAudioDevice' | 'setAudioVolume' | 'setAudioMute' | 'clearAudioEvents',
    params?: Record<string, unknown>,
  ) {
    if (disabled) return;
    setActionError('');
    setBusyKind(key);
    try {
      await onAction(action, params);
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setBusyKind(current => current === key ? null : current);
    }
  }

  function scheduleVolume(kind: AudioKind, value: number) {
    setDraftVolume(prev => ({ ...prev, [kind]: value }));
    const oldTimer = volumeTimers.current[kind];
    if (oldTimer != null) window.clearTimeout(oldTimer);
    volumeTimers.current[kind] = window.setTimeout(() => {
      delete volumeTimers.current[kind];
      void runAction(`${kind}-volume`, 'setAudioVolume', { kind, volume: value }).finally(() => {
        setDraftVolume(prev => {
          if (prev[kind] !== value) return prev;
          const next = { ...prev };
          delete next[kind];
          return next;
        });
      });
    }, 80);
  }

  function renderChannel(kind: AudioKind, label: string, state: AudioChannelState | undefined) {
    const device = state?.device ?? null;
    const devices = state?.devices ?? [];
    const volumeSupported = Boolean(device?.volumeSupported);
    const muteSupported = Boolean(device?.muteSupported);
    const volume = draftVolume[kind] ?? state?.volume ?? null;
    const muted = state?.muted ?? false;
    const fill = volume == null ? 0 : Math.round(Math.min(1, Math.max(0, volume)) * 100);
    const options = devices.map(item => {
      const tag = transportLabels[item.transport];
      return { value: String(item.id), label: tag ? `${item.name}（${tag}）` : item.name };
    });
    const Icon = kind === 'output' ? (muted ? VolumeXIcon : Volume2Icon) : (muted ? MicOffIcon : MicIcon);
    const switchDisabled = disabled || !devices.length || busyKind === `${kind}-device`;
    const muteDisabled = disabled || !muteSupported || busyKind === `${kind}-mute`;
    const sliderDisabled = disabled || !volumeSupported;

    return <div className="local-audio-channel" data-kind={kind}>
      <div className="local-audio-channel-head">
        <span className="local-audio-label">
          <Icon size={14} aria-hidden="true" />
          <span>{label}</span>
          {device && transportLabels[device.transport] ? <small className="local-audio-tag">{transportLabels[device.transport]}</small> : null}
        </span>
        <span className="local-audio-value" aria-live="polite">{percentLabel(volume, muted)}</span>
      </div>
      <div className="local-audio-device-row">
        <Select
          id={`${id}-${kind}-device`}
          label={`${label}设备`}
          value={device ? String(device.id) : ''}
          options={options.length ? options : [{ value: '', label: state?.error || '无可用设备', disabled: true }]}
          disabled={switchDisabled}
          onChange={value => {
            const deviceId = Number(value);
            if (Number.isFinite(deviceId) && deviceId !== device?.id) {
              void runAction(`${kind}-device`, 'setAudioDevice', { kind, deviceId });
            }
          }}
        />
      </div>
      <div className="local-audio-control-row">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={muted ? `取消${label}静音` : `${label}静音`}
          aria-pressed={muted}
          disabled={muteDisabled}
          onClick={() => void runAction(`${kind}-mute`, 'setAudioMute', { kind, muted: !muted })}
        >
          <Icon size={14} aria-hidden="true" />
        </Button>
        <input type="range"
          className="local-audio-slider"
          aria-label={`${label}音量`}
          min={0}
          max={100}
          step={1}
          value={volume == null ? 0 : fill}
          disabled={sliderDisabled}
          style={{ ['--fh-fill' as string]: `${fill}%` }}
          onChange={event => scheduleVolume(kind, Number(event.target.value) / 100)}
        />
      </div>
      {device && !volumeSupported ? <small className="local-audio-hint fh-muted">该设备不支持系统音量调节</small> : null}
    </div>;
  }

  const eventCount = audio?.events?.length ?? 0;
  const statusError = error || audio?.error || actionError;

  return <section aria-label="音量与音频设备" className={compact ? 'local-overview-card-audio' : 'local-overview-section local-overview-audio'}>
    {!compact ? <div className="flex flex-wrap items-center justify-between gap-2">
      <h2>音量与音频设备</h2>
      {audio?.at ? <small className="fh-muted">{formatTimestamp(audio.at, 'clock')} 更新</small> : null}
    </div> : null}
    <div className={compact ? 'local-audio-grid compact' : 'local-audio-grid'}>
      {renderChannel('output', '输出', audio?.output)}
      {renderChannel('input', '输入', audio?.input)}
    </div>
    {statusError ? <p className="local-audio-error" role="alert">{statusError}</p> : null}
    {compact && onOpenEvents ? <div className="local-audio-card-footer">
      <Button size="xs" variant="ghost" disabled={disabled} onClick={onOpenEvents}>
        变化事件{eventCount ? `（${eventCount}）` : ''} <ArrowUpRightIcon size={12} aria-hidden="true" />
      </Button>
    </div> : null}
  </section>;
}

/** 独立详情窗口的变化事件区：支持按 全部 / 输出 / 输入 / Dock 标签切换查看与清空。 */
export function OverviewEvents({
  events = [],
  disabled = false,
  onClear,
}: {
  events?: AudioEvent[];
  disabled?: boolean;
  onClear: () => Promise<void>;
}) {
  const [tab, setTab] = useState<EventTab>('all');
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState('');
  const filtered = tab === 'all' ? events : events.filter(event => event.kind === tab);

  async function handleClear() {
    if (disabled || clearing) return;
    setError('');
    setClearing(true);
    try {
      await onClear();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setClearing(false);
    }
  }

  return <section aria-label="变化事件" className="local-overview-section local-overview-events">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2>变化事件</h2>
      <div className="flex flex-wrap items-center gap-2">
        <ToggleGroup<EventTab> className="local-dock-segments fh-segments" aria-label="事件分类"
          value={[tab]} onValueChange={([next]) => { if (next) setTab(next); }}>
          {eventTabs.map(item => <Toggle key={item.value} value={item.value} className="local-dock-segment">
            {item.label}
          </Toggle>)}
        </ToggleGroup>
        {events.length ? <Button size="sm" variant="ghost" disabled={disabled || clearing}
          aria-label="清空变化事件" onClick={() => void handleClear()}>
          <Trash2Icon size={13} aria-hidden="true" />清空
        </Button> : null}
      </div>
    </div>
    {error ? <p className="local-audio-error" role="alert">{error}</p> : null}
    {filtered.length ? <ul className="local-audio-event-list">
      {filtered.map(event => <li key={event.id}>
        <span className="local-audio-event-main">
          <small className="local-audio-tag" data-event-kind={event.kind}>{kindBadges[event.kind]}</small>
          <span className="local-audio-event-summary">{event.summary}</span>
        </span>
        <time dateTime={new Date(event.at).toISOString()}>{formatTimestamp(event.at, 'clock')}</time>
      </li>)}
    </ul> : <p className="local-audio-empty fh-muted">暂无{tab === 'all' ? '' : `${kindBadges[tab]}`}变化事件</p>}
  </section>;
}
