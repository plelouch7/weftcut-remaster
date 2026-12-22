// The strip above the ruler: the whole composition in miniature and, over it,
// the part the lanes show. Drag that window to scroll, drag an end to zoom
// about the other, press elsewhere to go there, double-click to fit, turn the
// wheel to zoom. The zoom buttons stand beside it.
//
// It owns no view state: it reads the scroll offset from `timelineScrollStore`
// and asks for changes through `onScroll` and `onZoom` (`useTimelineView`).
// See docs/features.md § Timeline overview.
import { memo, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Maximize2, ZoomIn, ZoomOut } from "lucide-react";
import { AppIcon } from "@/components/AppIcon";
import type { TrackSummary } from "../ipc";
import { ctrlWheelZoomRatio } from "../lib/ctrlWheelZoom";
import { usePointerGesture } from "../hooks/usePointerGesture";
import { uiPixels, useUiScale } from "../settings/layoutTheme";
import { UI_METRICS } from "../settings/uiMetrics";
import { timelineScrollKey, timelineScrollLeftPx, useTimelineScrollStore } from "../state/timelineScrollStore";
import { headerColumnPx, visualOrderedTracks } from "./geometry";
import { timelineLayerTheme } from "./layerTheme";
import { wheelPixels } from "./wheelScroll";
import { ACTION_DEFS } from "../shortcuts/defs";
import { overviewWindow, zoomForWindowEnd, type WindowEnd } from "./overview";

/// One path per colour, so a long project costs a few nodes and not one a clip.
const OverviewClips = memo(function OverviewClips({ tracks, totalSec }: { tracks: TrackSummary[]; totalSec: number }) {
  const paths = useMemo(() => {
    const byColor = new Map<string, string>();
    visualOrderedTracks(tracks).forEach(({ track }, row) => {
      for (const layer of track.layers) {
        const theme = timelineLayerTheme(layer.params.kind, layer.color_hint);
        const color = layer.params.kind === "Color" ? theme.surface : theme.accent;
        const x0 = layer.t_start_us / 1_000_000;
        const x1 = layer.t_end_us / 1_000_000;
        byColor.set(color, `${byColor.get(color) ?? ""}M${x0} ${row + 0.1}H${x1}V${row + 0.9}H${x0}Z`);
      }
    });
    return [...byColor];
  }, [tracks]);
  return (
    <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true"
      viewBox={`0 0 ${totalSec} ${Math.max(1, tracks.length)}`} preserveAspectRatio="none">
      {paths.map(([color, d]) => <path key={color} d={d} fill={color} opacity={0.75} />)}
    </svg>
  );
});

export function TimelineOverview({
  compositionId, tracks, contentSec, pxPerSec, viewportWidthPx, onScroll, onZoom, onZoomSteps, onFit,
}: {
  compositionId: string | null;
  tracks: TrackSummary[];
  /// What the strip spans: the composition, without the lanes' post-roll.
  contentSec: number;
  pxPerSec: number;
  viewportWidthPx: number;
  onScroll: (scrollLeftPx: number) => void;
  /// Zoom to `pxPerSec`, holding the lane's left (0) or right end.
  onZoom: (pxPerSec: number, anchorXPx: number) => void;
  /// Zoom by doublings, holding the playhead: the zoom keys' own path.
  onZoomSteps: (steps: number) => void;
  onFit: () => void;
}) {
  useUiScale(); // header column and strip height
  const { t } = useTranslation();
  const beginGesture = usePointerGesture();
  const stripRef = useRef<HTMLDivElement>(null);
  const scrollLeftPx = useTimelineScrollStore((s) => s.scrollLeftPx[timelineScrollKey(compositionId)] ?? 0);
  const shown = overviewWindow({ scrollLeftPx, pxPerSec, viewportWidthPx, contentSec });

  /// Strip travel in seconds; the strip spans a fixed `contentSec`, so the
  /// ratio holds while the gesture changes the zoom under it.
  const secPerPx = (): number => {
    const width = stripRef.current?.getBoundingClientRect().width ?? 0;
    return width > 0 ? contentSec / width : 0;
  };

  const pan = (e: React.PointerEvent, fromScrollPx: number) => {
    const ratio = secPerPx() * pxPerSec;
    const { clientX } = e;
    beginGesture(e.pointerId, {
      move: (event) => onScroll(fromScrollPx + (event.clientX - clientX) * ratio),
      release: () => {},
      cancel: () => onScroll(fromScrollPx),
    });
  };

  const onStripDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const rect = stripRef.current?.getBoundingClientRect();
    if (!rect) return;
    const pressedSec = (e.clientX - rect.left) * secPerPx();
    const centred = Math.max(0, pressedSec * pxPerSec - viewportWidthPx / 2);
    onScroll(centred);
    pan(e, centred);
  };

  const onWindowDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    // Read at the press: the rendered offset can be a frame old.
    pan(e, timelineScrollLeftPx(compositionId));
  };

  const onEndDown = (end: WindowEnd) => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const { clientX } = e;
    const ratio = secPerPx();
    const anchorXPx = end === "start" ? viewportWidthPx : 0;
    const zoomBy = (dxPx: number) =>
      onZoom(zoomForWindowEnd({ end, dxSec: dxPx * ratio, pxPerSec, viewportWidthPx }), anchorXPx);
    beginGesture(e.pointerId, {
      move: (event) => zoomBy(event.clientX - clientX),
      release: () => {},
      cancel: () => zoomBy(0),
    });
  };

  const pct = (sec: number) => `${(sec / contentSec) * 100}%`;
  return (
    <div className="grid shrink-0 border-b border-border-soft bg-card" data-testid="timeline-overview"
      style={{ gridTemplateColumns: `${headerColumnPx()}px minmax(0, 1fr)`, height: uiPixels(UI_METRICS.timeline.overviewHeight) }}>
      <div className="flex items-center justify-end gap-0.5 border-r border-border px-1">
        {([
          ["zoomTimelineOut", ZoomOut, () => onZoomSteps(-1)],
          ["zoomTimelineFit", Maximize2, onFit],
          ["zoomTimelineIn", ZoomIn, () => onZoomSteps(1)],
        ] as const).map(([action, icon, run]) => (
          <button key={action} type="button" data-testid={`timeline-overview-${action}`} onClick={run}
            title={t(ACTION_DEFS[action].labelKey)} aria-label={t(ACTION_DEFS[action].labelKey)}
            className="flex h-full items-center rounded-sm px-1 text-muted-foreground hover:bg-secondary hover:text-foreground">
            <AppIcon icon={icon} size="caption" aria-hidden />
          </button>
        ))}
      </div>
      <div ref={stripRef} data-testid="timeline-overview-strip" className="relative overflow-hidden bg-black/25"
        title={t("timeline.overview_hint")} onPointerDown={onStripDown} onDoubleClick={onFit}
        onWheel={(e) => onZoomSteps(Math.log2(ctrlWheelZoomRatio(wheelPixels(e.deltaY, e.deltaMode))))}>
        <OverviewClips tracks={tracks} totalSec={contentSec} />
        <div data-testid="timeline-overview-window" onPointerDown={onWindowDown}
          className="absolute inset-y-0 cursor-grab rounded-sm border border-foreground/50 bg-foreground/15 hover:bg-foreground/20 active:cursor-grabbing"
          // The minimum keeps both ends and a grip in reach on a long project.
          style={{ left: pct(shown.startSec), width: pct(shown.endSec - shown.startSec), minWidth: uiPixels(UI_METRICS.timeline.overviewWindowMin) }}>
          {(["start", "end"] as const).map((end) => (
            <span key={end} data-testid={`timeline-overview-${end}`} onPointerDown={onEndDown(end)}
              className={`absolute inset-y-0 w-[calc(7*var(--ui-px))] cursor-ew-resize bg-foreground/40 hover:bg-foreground/70 ${end === "start" ? "left-0" : "right-0"}`} />
          ))}
        </div>
      </div>
    </div>
  );
}
