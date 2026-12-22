// Geometry of the overview strip (`TimelineOverview.tsx`). Pure.
import { clamp, MAX_PX_PER_SEC } from "./geometry";

export type WindowEnd = "start" | "end";

/// The span the lanes show, cut to the composition the strip covers: the
/// post-roll past its end has nothing to draw.
export function overviewWindow(view: {
  scrollLeftPx: number;
  pxPerSec: number;
  viewportWidthPx: number;
  contentSec: number;
}): { startSec: number; endSec: number } {
  const { scrollLeftPx, pxPerSec, viewportWidthPx, contentSec } = view;
  const startSec = clamp(scrollLeftPx / pxPerSec, 0, contentSec);
  return { startSec, endSec: clamp((scrollLeftPx + viewportWidthPx) / pxPerSec, startSec, contentSec) };
}

/// The scale at which the lanes show the window with `end` moved by `dxSec` and
/// the other end where it was. The zoom-out stop is the view's own to apply.
export function zoomForWindowEnd(drag: {
  end: WindowEnd;
  dxSec: number;
  pxPerSec: number;
  viewportWidthPx: number;
}): number {
  const { end, dxSec, pxPerSec, viewportWidthPx } = drag;
  const spanSec = viewportWidthPx / pxPerSec + (end === "end" ? dxSec : -dxSec);
  return spanSec <= viewportWidthPx / MAX_PX_PER_SEC ? MAX_PX_PER_SEC : viewportWidthPx / spanSec;
}
