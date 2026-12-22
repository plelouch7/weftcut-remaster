// Where a tracked subject is on the composition, and the keyframes that make a
// clip follow it (ADR 0205). Pure: `track.ts` does the picking, the tracking
// call and the commit.
import type { AnimTrack, CompositionSummary, LayerSummary } from "../ipc";
import { snapFrameCeil } from "../frames";
import { HOLD_EXTRAPOLATION } from "../../shared/keyframe";
import { newKey } from "../keyframe/edits";
import { pictureAtUs } from "../layerTiming";
import { layerFrameAt } from "../preview/centerInFrame";
import { anchorCompensation, compDeltaToLocal, layerQuad, type LayerQuadInput, type Pt } from "../preview/gizmoGeometry";
import { quadAabb } from "../preview/previewSnap";
import { scaleToFrame } from "../preview/scaleToFrame";
import { pointInQuad } from "../preview/textHitTest";
import { anchorOr } from "../render/anchorPivot";

export type Size = { w: number; h: number };
/** `t_us` is source time; `x` and `y` are fractions of the source picture. */
export interface TrackPoint { t_us: number; x: number; y: number }
/** An instant on the composition's clock, and a place. */
export interface Sample extends Pt { tUs: number }

/** The fraction of the source picture under a composition point. */
export function fractionAt(frame: LayerQuadInput, p: Pt): Pt | null {
  const d = compDeltaToLocal({ x: p.x - frame.x, y: p.y - frame.y }, frame);
  return d && { x: anchorOr(frame.anchorX) + d.x / frame.naturalW, y: anchorOr(frame.anchorY) + d.y / frame.naturalH };
}

function pointOf(frame: LayerQuadInput, f: Pt): Pt {
  const d = anchorCompensation(frame, f.x - anchorOr(frame.anchorX), f.y - anchorOr(frame.anchorY));
  return { x: frame.x + d.x, y: frame.y + d.y };
}

/** The topmost shown video clip under a point, among the tracks below `follower`. */
export function videoUnder(
  comp: Pick<CompositionSummary, "tracks">, follower: string, tUs: number, point: Pt,
  sizeOf: (layerId: string) => Size | null,
): LayerSummary | null {
  const top = comp.tracks.findIndex((track) => track.layers.some((l) => l.id === follower));
  for (const track of comp.tracks.slice(0, Math.max(0, top)).reverse()) {
    if (!track.enabled) continue;
    for (const layer of track.layers) {
      if (layer.params.kind !== "VideoClip" || !layer.enabled || tUs < layer.t_start_us || tUs >= layer.t_end_us) continue;
      const size = sizeOf(layer.id);
      if (size && pointInQuad(point, layerQuad(layerFrameAt(layer, tUs, size)))) return layer;
    }
  }
  return null;
}

/** The place in the source of the picture shown at each composition frame of
 *  `[fromUs, toUs)`; before and after what was tracked, the nearest place. */
export function fractionsOverTime(
  video: LayerSummary, points: readonly TrackPoint[], fromUs: number, toUs: number, fps: { num: number; den: number },
): Sample[] {
  const out: Sample[] = [];
  const params = video.params as Parameters<typeof pictureAtUs>[0];
  let at = 0;
  for (let t = snapFrameCeil(fromUs, fps.num, fps.den); t < toUs; t = snapFrameCeil(t + 1, fps.num, fps.den)) {
    const picture = pictureAtUs(params, t - video.t_start_us);
    while (at + 1 < points.length && points[at + 1]!.t_us <= picture) at += 1;
    out.push({ tUs: t, x: points[at]!.x, y: points[at]!.y });
  }
  return out;
}

/** The same path in composition pixels, through the clip's own transform. */
export function onComposition(video: LayerSummary, size: Size, path: readonly Sample[]): Sample[] {
  return path.map((s) => ({ tUs: s.tUs, ...pointOf(layerFrameAt(video, s.tUs, size), s) }));
}

/** Position and scale that fill the composition with `video` and keep the
 *  subject as near its middle as the picture's edges allow. */
export function reframe(
  video: LayerSummary, size: Size, path: readonly Sample[], tUs: number, comp: Size,
): { scale: Pt; path: Sample[] } | null {
  const now = layerFrameAt(video, tUs, size);
  const fill = scaleToFrame(now, comp.w, comp.h, "fill");
  if (!fill) return null;
  // A clip already zoomed in further keeps its zoom.
  const zoom = Math.max(1, Math.abs(now.scaleX / fill.scaleX));
  const scale = { x: fill.scaleX * zoom, y: fill.scaleY * zoom };
  const place = path.map((s) => {
    const frame = { ...layerFrameAt(video, s.tUs, size), x: 0, y: 0, scaleX: scale.x, scaleY: scale.y };
    const subject = pointOf(frame, s);
    return { tUs: s.tUs, x: comp.w / 2 - subject.x, y: comp.h / 2 - subject.y, box: quadAabb(layerQuad(frame)) };
  });
  const inside = (v: number, low: number, high: number) => (low > high ? (low + high) / 2 : Math.min(high, Math.max(low, v)));
  return {
    scale,
    path: smooth(place).map((s, i) => {
      const box = place[i]!.box;
      return box ? { tUs: s.tUs, x: inside(s.x, comp.w - box.right, -box.left), y: inside(s.y, comp.h - box.bottom, -box.top) } : s;
    }),
  };
}

/** Half a second averaged either side: a camera that follows, not one that
 *  shakes with the subject. */
const SMOOTH_US = 500_000;
function smooth(path: readonly Sample[]): Sample[] {
  let first = 0, end = 0, x = 0, y = 0;
  return path.map((s) => {
    // The window shrinks alike on both sides near an end, so it stays centred.
    const half = Math.min(SMOOTH_US, s.tUs - path[0]!.tUs, path.at(-1)!.tUs - s.tUs);
    while (end < path.length && path[end]!.tUs <= s.tUs + half) { x += path[end]!.x; y += path[end]!.y; end += 1; }
    while (end > 0 && path[end - 1]!.tUs > s.tUs + half) { end -= 1; x -= path[end]!.x; y -= path[end]!.y; }
    while (path[first]!.tUs < s.tUs - half) { x -= path[first]!.x; y -= path[first]!.y; first += 1; }
    while (first > 0 && path[first - 1]!.tUs >= s.tUs - half) { first -= 1; x += path[first]!.x; y += path[first]!.y; }
    return { tUs: s.tUs, x: x / (end - first), y: y / (end - first) };
  });
}

/** Well inside `MAX_RESIDENT_KEYFRAMES`, and few enough to edit by hand. */
const MAX_KEYS = 1000;

/** A keyframed track through `axis` of a path, with only the keys that keep it
 *  within `tolerance`. Times are relative to `layerStartUs`. */
export function trackThrough(path: readonly Sample[], axis: "x" | "y", layerStartUs: number, tolerance: number): AnimTrack<number> {
  let kept = simplify(path, axis, tolerance);
  for (let wider = tolerance * 2; kept.length > MAX_KEYS; wider *= 2) kept = simplify(path, axis, wider);
  if (kept.length === 1 || kept.every((s) => s[axis] === kept[0]![axis])) return { mode: "Static", value: kept[0]![axis] };
  return {
    mode: "Keyframed",
    value: kept.map((s) => newKey(crypto.randomUUID(), s.tUs - layerStartUs, s[axis])),
    extrapolate: { ...HOLD_EXTRAPOLATION },
  };
}

/** Ramer-Douglas-Peucker on one value over time. */
function simplify(path: readonly Sample[], axis: "x" | "y", tolerance: number): Sample[] {
  const keep = new Set([0, path.length - 1]);
  const spans: [number, number][] = [[0, path.length - 1]];
  for (let span = spans.pop(); span; span = spans.pop()) {
    const [a, b] = span, from = path[a]!, to = path[b]!;
    let far = -1, most = tolerance;
    for (let i = a + 1; i < b; i += 1) {
      const s = path[i]!;
      const off = Math.abs(s[axis] - from[axis] - ((to[axis] - from[axis]) * (s.tUs - from.tUs)) / (to.tUs - from.tUs));
      if (off > most) { most = off; far = i; }
    }
    if (far < 0) continue;
    keep.add(far);
    spans.push([a, far], [far, b]);
  }
  return path.filter((_, i) => keep.has(i));
}
