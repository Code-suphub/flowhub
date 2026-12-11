import type { CSSProperties } from 'react';
import { Button } from '../shared/ui';

export type DockPosition = 'left' | 'bottom' | 'right';

type DisplayFrame = { x: number; y: number; width: number; height: number };

export interface OverviewDisplay {
  id: number | null;
  name: string;
  primary: boolean;
  builtIn?: boolean;
  dockReachable: boolean;
  frame?: DisplayFrame;
}

function mapFrames(displays: OverviewDisplay[]): CSSProperties[] | undefined {
  const frames = displays.flatMap(({ frame }) => frame && frame.width > 0 && frame.height > 0 ? [frame] : []);
  if (frames.length !== displays.length || frames.length === 0) return;

  const x = Math.min(...frames.map(frame => frame.x));
  const y = Math.min(...frames.map(frame => frame.y));
  const width = Math.max(...frames.map(frame => frame.x + frame.width)) - x;
  const height = Math.max(...frames.map(frame => frame.y + frame.height)) - y;
  // Use a list when the map would produce tiny or overlapping click targets.
  if (frames.some((frame, index) => frame.width / width < .26 || frame.height / height < .32 ||
      frames.slice(index + 1).some(other =>
        Math.min(frame.x + frame.width, other.x + other.width) - Math.max(frame.x, other.x) > 1 &&
        Math.min(frame.y + frame.height, other.y + other.height) - Math.max(frame.y, other.y) > 1))) return;

  return frames.map(frame => ({
    left: `${100 * (frame.x - x) / width}%`,
    top: `${100 * (frame.y - y) / height}%`,
    width: `${100 * frame.width / width}%`,
    height: `${100 * frame.height / height}%`,
  }));
}

export function DockDisplayMap({ displays, current, position, destinations, disabled, onMove }: {
  displays: OverviewDisplay[];
  current?: OverviewDisplay;
  position?: DockPosition;
  destinations: OverviewDisplay[];
  disabled: boolean;
  onMove(display: OverviewDisplay): void;
}) {
  const frames = mapFrames(displays);
  return <div className="local-display-map" role="group" aria-label="Dock 屏幕排列">
    <div className="local-display-map-tiles" data-arranged={Boolean(frames)}>
      {displays.map((display, index) => {
        const active = current === display;
        const canMove = !disabled && destinations.includes(display);
        const name = display.builtIn ? '内置屏' : display.name;
        return <div className="local-display-tile" key={display.id ?? index} style={frames?.[index]} title={display.name}>
          <Button size="sm" className="local-display-target" disabled={!active && !canMove}
            data-dock-edge={active ? position : undefined} aria-pressed={active}
            aria-disabled={active || undefined}
            aria-label={active ? `当前 Dock：${display.name}` : `将 Dock 移到 ${display.name}`}
            title={active ? `Dock 位于 ${display.name}` : display.name}
            onClick={() => { if (canMove) onMove(display); }}>
            <span className="local-display-name">{name}</span>
            {active ? <span className="local-display-marker">当前 Dock</span> : null}
          </Button>
        </div>;
      })}
    </div>
  </div>;
}
