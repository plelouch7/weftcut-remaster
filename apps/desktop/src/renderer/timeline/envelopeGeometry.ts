// Arithmetic of the on-clip envelope: the fade handles and the gain line that
// `ClipEnvelope.tsx` draws. Pure and DOM-free; every result is a value a commit
// can write as it stands.
import { adjacentFrameBoundaryUs, snapFrameRound } from "../frames";
import type { AnimTrack } from "../ipc";
import { GAIN_DB } from "../keyframe/descriptors";
import { retimeKeyframe, upsertKeyframe } from "../keyframe/edits";
import { clamp } from "./geometry";

/// The gain line's axis: the inspector field's own range, so neither surface
/// reaches a gain the other cannot.
export const GAIN_AXIS = { vmin: GAIN_DB.min ?? -30, vmax: GAIN_DB.max ?? 20 };
const GAIN_STEP_DB = 0.5;
const GAIN_FINE_STEP_DB = 0.1;

export type FadeEdge = "in" | "out";

const roundTo = (value: number, step: number) => Number((Math.round(value / step) * step).toFixed(3));

/// A fade's length after its handle travelled `dxPx`, on the frame grid. It
/// stops where the clip's other fade begins.
export function draggedFadeUs(a: {
  edge: FadeEdge;
  fromUs: number;
  dxPx: number;
  pxPerSec: number;
  otherUs: number;
  durationUs: number;
  fpsNum: number;
  fpsDen: number;
}): number {
  const dxUs = (a.dxPx / a.pxPerSec) * 1_000_000;
  const next = a.fromUs + (a.edge === "in" ? dxUs : -dxUs);
  const room = Math.max(0, a.durationUs - a.otherUs);
  return Math.min(room, snapFrameRound(clamp(next, 0, room), a.fpsNum, a.fpsDen));
}

/// Vertical travel as dB on the line's axis; `fine` is a tenth of it.
export function gainTravelDb(dyPx: number, heightPx: number, fine: boolean): number {
  if (heightPx <= 0) return 0;
  return (-dyPx / heightPx) * (GAIN_AXIS.vmax - GAIN_AXIS.vmin) * (fine ? 0.1 : 1);
}

/// The whole envelope raised by `db`. Keys move together and stop together at
/// the axis's ends, so their shape survives.
export function raisedGain(track: AnimTrack<number>, db: number, fine: boolean): AnimTrack<number> {
  const step = fine ? GAIN_FINE_STEP_DB : GAIN_STEP_DB;
  const { vmin, vmax } = GAIN_AXIS;
  if (track.mode === "Static") {
    return { mode: "Static", value: clamp(roundTo(track.value + db, step), vmin, vmax) };
  }
  const values = track.value.map((k) => k.value);
  // A key already past an end (written by a tool) may stay, never go further.
  const lo = Math.min(0, vmin - Math.min(...values));
  const hi = Math.max(0, vmax - Math.max(...values));
  const by = clamp(roundTo(db, step), lo, hi);
  return { ...track, value: track.value.map((k) => ({ ...k, value: k.value + by })) };
}

/// Key `id` moved by a drag: its gain on the axis, its time on the frame grid,
/// strictly between its neighbours and inside the clip.
export function movedGainKey(a: {
  track: Extract<AnimTrack<number>, { mode: "Keyframed" }>;
  id: string;
  dxPx: number;
  pxPerSec: number;
  db: number;
  fine: boolean;
  durationUs: number;
  fpsNum: number;
  fpsDen: number;
}): AnimTrack<number> {
  const i = a.track.value.findIndex((k) => k.id === a.id);
  const key = a.track.value[i];
  if (!key) return a.track;
  const before = a.track.value[i - 1];
  const after = a.track.value[i + 1];
  const lo = before ? adjacentFrameBoundaryUs(before.t_us, 1, a.fpsNum, a.fpsDen) : 0;
  const hi = after
    ? adjacentFrameBoundaryUs(after.t_us, -1, a.fpsNum, a.fpsDen)
    : adjacentFrameBoundaryUs(a.durationUs, -1, a.fpsNum, a.fpsDen);
  const wantUs = snapFrameRound(Math.max(0, key.t_us + (a.dxPx / a.pxPerSec) * 1_000_000), a.fpsNum, a.fpsDen);
  // Neighbours a frame apart leave no room: the key keeps its time.
  const tUs = a.dxPx === 0 || hi < lo ? key.t_us : clamp(wantUs, lo, hi);
  const value = clamp(
    roundTo(key.value + a.db, a.fine ? GAIN_FINE_STEP_DB : GAIN_STEP_DB),
    GAIN_AXIS.vmin,
    GAIN_AXIS.vmax,
  );
  const moved = tUs === key.t_us ? a.track : retimeKeyframe(a.track, a.id, tUs);
  return moved.mode === "Keyframed"
    ? { ...moved, value: moved.value.map((k) => (k.id === a.id ? { ...k, value } : k)) }
    : moved;
}

/// A key dropped on the line at `tUs`, holding the gain the line has there, and
/// that key's id. A press on an existing key's frame answers that key.
export function withGainKey(
  track: AnimTrack<number>,
  tUs: number,
  db: number,
): { track: Extract<AnimTrack<number>, { mode: "Keyframed" }>; id: string } | null {
  const next = upsertKeyframe(track, tUs, db);
  if (next.mode !== "Keyframed") return null;
  const key = next.value.find((k) => k.t_us === tUs);
  return key ? { track: next, id: key.id } : null;
}
