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
  /** 该设备单独设置的输出音量上限百分比（1–99）；缺省表示不限。 */
  volumeLimit?: number;
  /** 该设备在蓝牙 HFP 通话模式（采样率 <= 24kHz）下的独立上限百分比（1–99）。 */
  hfpVolumeLimit?: number;
  /** 当前标称采样率（Hz）。 */
  sampleRate?: number;
  /** 当前是否处于蓝牙 HFP 通话模式。 */
  hfpMode?: boolean;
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
  type: 'volume' | 'volumeLimit' | 'volumeLimitHit' | 'mute' | 'device' | 'deviceAdded' | 'deviceRemoved' | 'dockPosition' | 'dockAutoHide' | 'dockDisplay';
  deviceName: string;
  summary: string;
}

export interface AudioSnapshot {
  at: number;
  output: AudioChannelState;
  input: AudioChannelState;
  events: AudioEvent[];
  volumeLimits?: Record<string, number>;
  hfpVolumeLimits?: Record<string, number>;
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

export type AudioAction = 'setAudioDevice' | 'setAudioVolume' | 'setAudioVolumeLimit' | 'setAudioMute' | 'clearAudioEvents';

/** 音量与音频设备控制区：支持输出/输入设备快捷切换、静音、音量滑块及按输出设备设置上限。 */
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
  onAction: (action: AudioAction, params?: Record<string, unknown>) => Promise<void>;
}) {
  const id = useId();
  const [busyKind, setBusyKind] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [draftVolume, setDraftVolume] = useState<Partial<Record<AudioKind, number>>>({});
  const [draftLimit, setDraftLimit] = useState<string | null>(null);
  const [draftHfpLimit, setDraftHfpLimit] = useState<string | null>(null);
  const volumeTimers = useRef<Partial<Record<AudioKind, number>>>({});

  const outputDevice = audio?.output?.device ?? null;
  useEffect(() => {
    setDraftLimit(null);
    setDraftHfpLimit(null);
  }, [outputDevice?.uid, outputDevice?.volumeLimit, outputDevice?.hfpVolumeLimit]);

  useEffect(() => () => {
    for (const timer of Object.values(volumeTimers.current)) {
      if (timer != null) window.clearTimeout(timer);
    }
  }, []);

  async function runAction(
    key: string,
    action: AudioAction,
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

  function scheduleVolume(kind: AudioKind, value: number, limitPercent?: number) {
    const bounded = kind === 'output' && limitPercent != null
      ? Math.min(value, limitPercent / 100)
      : value;
    setDraftVolume(prev => ({ ...prev, [kind]: bounded }));
    const oldTimer = volumeTimers.current[kind];
    if (oldTimer != null) window.clearTimeout(oldTimer);
    volumeTimers.current[kind] = window.setTimeout(() => {
      delete volumeTimers.current[kind];
      void runAction(`${kind}-volume`, 'setAudioVolume', { kind, volume: bounded }).finally(() => {
        setDraftVolume(prev => {
          if (prev[kind] !== bounded) return prev;
          const next = { ...prev };
          delete next[kind];
          return next;
        });
      });
    }, 80);
  }

  function commitLimit(device: AudioDevice, raw: string, mode: 'media' | 'hfp') {
    const clearDraft = () => (mode === 'hfp' ? setDraftHfpLimit(null) : setDraftLimit(null));
    const current = mode === 'hfp' ? device.hfpVolumeLimit : device.volumeLimit;
    const trimmed = raw.trim();
    if (!trimmed) {
      clearDraft();
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      setActionError('音量上限须为 1–100 的整数');
      return;
    }
    if ((parsed === 100 && current == null) || parsed === current) {
      clearDraft();
      return;
    }
    clearDraft();
    void runAction(`output-limit-${mode}`, 'setAudioVolumeLimit', { deviceUid: device.uid, volumeLimit: parsed, mode });
  }

  function renderChannel(kind: AudioKind, label: string, state: AudioChannelState | undefined) {
    const device = state?.device ?? null;
    const devices = state?.devices ?? [];
    const volumeSupported = Boolean(device?.volumeSupported);
    const muteSupported = Boolean(device?.muteSupported);
    const volume = draftVolume[kind] ?? state?.volume ?? null;
    const muted = state?.muted ?? false;
    const activeLimit = kind === 'output' && device
      ? (device.hfpMode ? (device.hfpVolumeLimit ?? device.volumeLimit) : device.volumeLimit)
      : undefined;
    const fill = volume == null ? 0 : Math.round(Math.min(1, Math.max(0, volume)) * 100);
    const options = devices.map(item => {
      const tag = transportLabels[item.transport];
      return { value: String(item.id), label: tag ? `${item.name}（${tag}）` : item.name };
    });
    const Icon = kind === 'output' ? (muted ? VolumeXIcon : Volume2Icon) : (muted ? MicOffIcon : MicIcon);
    const switchDisabled = disabled || !devices.length || busyKind === `${kind}-device`;
    const muteDisabled = disabled || !muteSupported || busyKind === `${kind}-mute`;
    const sliderDisabled = disabled || !volumeSupported;
    const showHfpLimit = kind === 'output' && device && volumeSupported && (device.transport === 'bluetooth' || device.hfpVolumeLimit != null);

    return <div className="local-audio-channel" data-kind={kind}>
      <div className="local-audio-channel-head">
        <span className="local-audio-label">
          <Icon size={14} aria-hidden="true" />
          <span>{label}</span>
          {device && transportLabels[device.transport] ? <small className="local-audio-tag">{transportLabels[device.transport]}</small> : null}
          {kind === 'output' && device?.hfpMode ? <small className="local-audio-tag">通话</small> : null}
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
          data-has-limit={activeLimit != null ? 'true' : undefined}
          style={{
            ['--fh-fill' as string]: `${fill}%`,
            ...(activeLimit != null ? { ['--fh-limit' as string]: `${activeLimit}%` } : {}),
          }}
          onChange={event => scheduleVolume(kind, Number(event.target.value) / 100, activeLimit)}
        />
      </div>
      {kind === 'output' && device && volumeSupported ? <>
        <div className="local-audio-limit-row">
          <label htmlFor={`${id}-output-limit`} className="fh-muted">设备上限</label>
          <div className="local-audio-limit-controls">
            <input
              id={`${id}-output-limit`}
              type="number"
              min={1}
              max={100}
              step={1}
              inputMode="numeric"
              className="local-audio-limit-input"
              aria-label={`${device.name}音量上限百分比`}
              placeholder="100"
              disabled={disabled || busyKind === 'output-limit-media'}
              value={draftLimit ?? (device.volumeLimit != null ? String(device.volumeLimit) : '')}
              onChange={event => setDraftLimit(event.target.value)}
              onBlur={() => { if (draftLimit != null) commitLimit(device, draftLimit, 'media'); }}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitLimit(device, event.currentTarget.value, 'media');
                  event.currentTarget.blur();
                } else if (event.key === 'Escape') {
                  setDraftLimit(null);
                  event.currentTarget.blur();
                }
              }}
            />
            <span className="fh-muted">%</span>
            {device.volumeLimit != null ? <Button
              size="xs"
              variant="ghost"
              disabled={disabled || busyKind === 'output-limit-media'}
              aria-label={`取消${device.name}音量上限`}
              onMouseDown={event => event.preventDefault()}
              onClick={() => void runAction('output-limit-media', 'setAudioVolumeLimit', { deviceUid: device.uid, volumeLimit: 100, mode: 'media' })}
            >
              取消
            </Button> : <small className="fh-muted">不限</small>}
          </div>
        </div>
        {showHfpLimit ? <div className="local-audio-limit-row">
          <label htmlFor={`${id}-output-hfp-limit`} className="fh-muted">通话上限 (HFP)</label>
          <div className="local-audio-limit-controls">
            <input
              id={`${id}-output-hfp-limit`}
              type="number"
              min={1}
              max={100}
              step={1}
              inputMode="numeric"
              className="local-audio-limit-input"
              aria-label={`${device.name}通话模式音量上限百分比`}
              placeholder={device.volumeLimit != null ? String(device.volumeLimit) : '100'}
              disabled={disabled || busyKind === 'output-limit-hfp'}
              value={draftHfpLimit ?? (device.hfpVolumeLimit != null ? String(device.hfpVolumeLimit) : '')}
              onChange={event => setDraftHfpLimit(event.target.value)}
              onBlur={() => { if (draftHfpLimit != null) commitLimit(device, draftHfpLimit, 'hfp'); }}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitLimit(device, event.currentTarget.value, 'hfp');
                  event.currentTarget.blur();
                } else if (event.key === 'Escape') {
                  setDraftHfpLimit(null);
                  event.currentTarget.blur();
                }
              }}
            />
            <span className="fh-muted">%</span>
            {device.hfpVolumeLimit != null ? <Button
              size="xs"
              variant="ghost"
              disabled={disabled || busyKind === 'output-limit-hfp'}
              aria-label={`取消${device.name}通话模式音量上限`}
              onMouseDown={event => event.preventDefault()}
              onClick={() => void runAction('output-limit-hfp', 'setAudioVolumeLimit', { deviceUid: device.uid, volumeLimit: 100, mode: 'hfp' })}
            >
              取消
            </Button> : <small className="fh-muted">跟随</small>}
          </div>
        </div> : null}
      </> : null}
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
