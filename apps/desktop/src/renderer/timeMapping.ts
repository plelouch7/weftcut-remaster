// Public timing seam for renderer and TS actor. Only this module knows the map
// variants; consumers ask for content time, rate, projection or a slice.
// Exact arithmetic delegates to the native/Wasm leaf, as frame snapping does.
import {
  MAX_CURVE_KNOTS,
  MAX_CURVE_SPEED,
  MAX_SPEED_POINTS,
  MIN_CURVE_SPEED,
  TimeMappingError,
  type AffineTimeMap,
  type ContentTiming,
  type CurveKnot,
  type CurveTimeMap,
  type ExactRange,
  type ExactTime,
  type SpeedPoint,
  type TimeMap,
  type TimeRatio,
} from '../shared/timeMapping';
import { calculateExact } from './eval';

export const ZERO_TIME: ExactTime = Object.freeze({ num: 0, den: 1 });
export const UNIT_RATE: TimeRatio = Object.freeze({ num: 1, den: 1 });

export function exactTime(num: number, den = 1): ExactTime {
  return calculateExact(8, { num, den });
}

/** Loading is strict; construction is allowed to reduce. Unknown variants and
 * malformed fractions must not become normal speed as a side effect of load. */
export function readExactTime(value: unknown): ExactTime {
  if (!value || typeof value !== 'object') throw new TimeMappingError('InvalidNumber');
  const v = value as Record<string, unknown>;
  if (typeof v.num !== 'number' || typeof v.den !== 'number') throw new TimeMappingError('InvalidNumber');
  const result = exactTime(v.num, v.den);
  if (result.num !== v.num || result.den !== v.den) throw new TimeMappingError('NonCanonical');
  return result;
}

export function addTime(a: ExactTime, b: ExactTime): ExactTime { return calculateExact(0, a, b); }
export function subtractTime(a: ExactTime, b: ExactTime): ExactTime { return calculateExact(1, a, b); }
export function multiplyTime(a: ExactTime, b: ExactTime): ExactTime { return calculateExact(2, a, b); }
export function divideTime(a: ExactTime, b: ExactTime): ExactTime { return calculateExact(3, a, b); }
export function compareTime(a: ExactTime, b: ExactTime): number { return calculateExact(4, a, b).num; }
export function roundTime(a: ExactTime): number { return calculateExact(5, a).num; }
export function floorTime(a: ExactTime): number { return calculateExact(6, a).num; }

/** UI/display and decoder boundaries only. Never feed this back into timing. */
export function approximateTime(a: ExactTime): number { return a.num / a.den; }

export function affineTimeMap(rate: TimeRatio = UNIT_RATE): AffineTimeMap {
  const canonical = readExactTime(rate);
  if (canonical.num <= 0) throw new TimeMappingError('NonPositiveRate');
  return { kind: 'Affine', rate: canonical };
}

export function readTimeMap(value: unknown): TimeMap {
  if (!value || typeof value !== 'object') throw new TimeMappingError('UnknownTimeMap');
  const v = value as Record<string, unknown>;
  if (v.kind === 'Curve') return readCurve(v);
  if (v.kind !== 'Affine') throw new TimeMappingError('UnknownTimeMap');
  return affineTimeMap(readExactTime(v.rate));
}

// Maps are immutable once stored, and a preview frame reads each one several
// times, so a map is checked once per object.
const checkedCurves = new WeakSet<object>();
function readCurve(value: Record<string, unknown>): CurveTimeMap {
  const map = value as unknown as CurveTimeMap;
  if (checkedCurves.has(value)) return map;
  const { knots, offset_us } = map;
  if (!Number.isSafeInteger(offset_us) || !Array.isArray(knots)) throw new TimeMappingError('InvalidNumber');
  if (knots.length < 2 || knots.length > MAX_CURVE_KNOTS) throw new TimeMappingError('InvalidRange');
  knots.forEach((k: CurveKnot, i) => {
    if (!Number.isSafeInteger(k?.t_us) || !Number.isSafeInteger(k.c_us)) throw new TimeMappingError('InvalidNumber');
    const p = knots[i - 1] as CurveKnot | undefined;
    if (p && (k.t_us <= p.t_us || k.c_us <= p.c_us)) throw new TimeMappingError('NonPositiveRate');
  });
  if (Object.isFrozen(value)) checkedCurves.add(value);
  return map;
}

/** The straight piece holding `at` on the knots' `axis`; an end piece extends. */
function curvePiece(map: CurveTimeMap, at: number, axis: 't_us' | 'c_us'): { a: CurveKnot; b: CurveKnot } {
  let i = 1;
  while (i < map.knots.length - 1 && map.knots[i]![axis] <= at) i++;
  return { a: map.knots[i - 1]!, b: map.knots[i]! };
}
/** Content played `t` after the first knot. */
function curveAtUs(map: CurveTimeMap, t: number): number {
  const { a, b } = curvePiece(map, t, 't_us');
  return a.c_us + (t - a.t_us) * ((b.c_us - a.c_us) / (b.t_us - a.t_us));
}

/** Content played in the clip's first `local`; negative before its start. A
 *  curve answers in whole µs: its pieces' rates have unrelated denominators,
 *  and a late cut of a long source would overflow an exact fraction. The error
 *  never accumulates into the shape, which only `offset_us` moves along. */
export function mapElapsed(map: TimeMap, local: ExactTime): ExactTime {
  if (map.kind === 'Affine') return multiplyTime(local, readExactTime(map.rate));
  return exactTime(Math.round(mapElapsedUs(map, approximateTime(local))));
}
/** `mapElapsed` for a render clock already in floating µs. */
export function mapElapsedUs(map: TimeMap, localUs: number): number {
  return map.kind === 'Affine' ? localUs * approximateTime(map.rate)
    : curveAtUs(map, map.offset_us + localUs) - curveAtUs(map, map.offset_us);
}
/** Inverse of `mapElapsed`: when `content` of the clip has played. */
export function mapLocal(map: TimeMap, content: ExactTime): ExactTime {
  if (map.kind === 'Affine') return divideTime(content, readExactTime(map.rate));
  const at = approximateTime(content) + curveAtUs(map, map.offset_us);
  const { a, b } = curvePiece(map, at, 'c_us');
  return exactTime(Math.round(a.t_us + (at - a.c_us) * ((b.t_us - a.t_us) / (b.c_us - a.c_us)) - map.offset_us));
}
/** Source µs per timeline µs at one instant. */
export function mapRateAtUs(map: TimeMap, localUs: number): number {
  if (map.kind === 'Affine') return approximateTime(map.rate);
  const { a, b } = curvePiece(map, map.offset_us + localUs, 't_us');
  return (b.c_us - a.c_us) / (b.t_us - a.t_us);
}
/** The map of a clip whose own start moved by `deltaUs` (whole µs). */
export function shiftMap(map: TimeMap, deltaUs: number): TimeMap {
  return map.kind === 'Affine' ? map : { ...map, offset_us: map.offset_us + deltaUs };
}

export function contentTiming(contentIn: ExactTime, contentOut: ExactTime, rate: TimeRatio = UNIT_RATE): ContentTiming {
  return mappedTiming(contentIn, contentOut, affineTimeMap(rate));
}
export function mappedTiming(contentIn: ExactTime, contentOut: ExactTime, map: TimeMap): ContentTiming {
  const start = readExactTime(contentIn);
  const end = readExactTime(contentOut);
  if (compareTime(start, end) >= 0) throw new TimeMappingError('InvalidRange');
  return { time_map: readTimeMap(map), content_in: start, content_out: end };
}

export function readContentTiming(value: unknown): ContentTiming {
  if (!value || typeof value !== 'object') throw new TimeMappingError('InvalidRange');
  const v = value as Record<string, unknown>;
  return mappedTiming(readExactTime(v.content_in), readExactTime(v.content_out), readTimeMap(v.time_map));
}

/** Finite queries outside the visible range are permitted, without clamping. */
export function mapContentTime(timing: ContentTiming, localTime: ExactTime): ExactTime {
  return addTime(timing.content_in, mapElapsed(readTimeMap(timing.time_map), localTime));
}

export function contentRateAt(timing: ContentTiming, localTime: ExactTime): TimeRatio {
  readExactTime(localTime);
  const map = readTimeMap(timing.time_map);
  // A curve has no one exact rate; ask `mapRateAtUs` or `averageRate`.
  if (map.kind !== 'Affine') throw new TimeMappingError('UnknownTimeMap');
  return map.rate;
}

export function timingDuration(timing: ContentTiming): ExactTime {
  return divideTime(subtractTime(timing.content_out, timing.content_in), contentRateAt(timing, ZERO_TIME));
}

/** Returns candidate LOCAL half-open intervals; never a promised unique inverse.
 * By default intersects the selected content window. Borrowed-handle callers
 * explicitly request extension instead of changing everyone's boundary policy. */
export function projectContentRange(timing: ContentTiming, range: ExactRange, extend = false): ExactRange[] {
  if (compareTime(range.start, range.end) > 0) throw new TimeMappingError('InvalidRange');
  const start = !extend && compareTime(range.start, timing.content_in) < 0 ? timing.content_in : range.start;
  const end = !extend && compareTime(range.end, timing.content_out) > 0 ? timing.content_out : range.end;
  if (compareTime(start, end) >= 0) return [];
  const rate = contentRateAt(timing, ZERO_TIME);
  return [{ start: divideTime(subtractTime(start, timing.content_in), rate), end: divideTime(subtractTime(end, timing.content_in), rate) }];
}

/** Trim/split: preserve rate and rebase the local origin, without quantizing.
 * Extension is allowed: content availability is the editor's separate check. */
export function sliceTiming(timing: ContentTiming, localRange: ExactRange): ContentTiming {
  if (compareTime(localRange.start, localRange.end) >= 0) throw new TimeMappingError('InvalidRange');
  return contentTiming(mapContentTime(timing, localRange.start), mapContentTime(timing, localRange.end), contentRateAt(timing, localRange.start));
}

/** `outer` maps an intermediate composition to content; `inner` maps this
 * clip's local clock to that intermediate composition. No grid snap here. */
export function composeTiming(outer: ContentTiming, inner: ContentTiming): ContentTiming {
  return contentTiming(
    mapContentTime(outer, inner.content_in),
    mapContentTime(outer, inner.content_out),
    multiplyTime(contentRateAt(outer, inner.content_in), contentRateAt(inner, ZERO_TIME)),
  );
}

/** Retime only after the editor has snapped actualDuration to its own grid. */
export function retimeTiming(timing: ContentTiming, actualDuration: ExactTime): ContentTiming {
  if (compareTime(actualDuration, ZERO_TIME) <= 0) throw new TimeMappingError('InvalidRange');
  return contentTiming(timing.content_in, timing.content_out,
    divideTime(subtractTime(timing.content_out, timing.content_in), actualDuration));
}

/** The same operation scales a key time or fade duration. Out-of-range key
 * times (including negative ones) are retained, never clamped to the clip. */
export function retimeAnimationTime(time: ExactTime, oldDuration: ExactTime, newDuration: ExactTime): ExactTime {
  if (compareTime(oldDuration, ZERO_TIME) <= 0 || compareTime(newDuration, ZERO_TIME) <= 0) throw new TimeMappingError('InvalidRange');
  return multiplyTime(time, divideTime(newDuration, oldDuration));
}

/** An odd count puts one piece astride the middle, so the speeds authored at
 *  the start, the middle and the end are read back exactly. */
const CURVE_STEPS = 65;

/** The speed `points` ask for at fraction `at` of the content. */
export function speedAt(points: readonly SpeedPoint[], at: number): number {
  let i = 1;
  while (i < points.length - 1 && points[i]!.at < at) i++;
  const a = points[i - 1]!, b = points[i]!;
  return a.speed + (b.speed - a.speed) * Math.min(1, Math.max(0, (at - a.at) / (b.at - a.at)));
}

export function checkSpeedPoints(points: readonly SpeedPoint[]): void {
  if (!Array.isArray(points) || points.length < 2 || points.length > MAX_SPEED_POINTS) throw new TimeMappingError('InvalidRange');
  points.forEach((p, i) => {
    if (!Number.isFinite(p?.at) || !Number.isFinite(p.speed)) throw new TimeMappingError('InvalidNumber');
    if (p.speed < MIN_CURVE_SPEED || p.speed > MAX_CURVE_SPEED || (i > 0 && p.at <= points[i - 1]!.at)) throw new TimeMappingError('InvalidRange');
  });
  if (points[0]!.at !== 0 || points[points.length - 1]!.at !== 1) throw new TimeMappingError('InvalidRange');
}

/** Equal slices of the content, each at one speed: how long `spanUs` lasts, and
 *  the map once the editor has snapped that length to `durationUs`. */
function curveSlices(points: readonly SpeedPoint[], spanUs: number): number[] {
  const steps = Math.max(1, Math.min(CURVE_STEPS, Math.floor(spanUs / 1000)));
  return Array.from({ length: steps }, (_, i) => spanUs / steps / speedAt(points, steps === 1 ? 0.5 : i / (steps - 1)));
}
export function curveDurationUs(points: readonly SpeedPoint[], spanUs: number): number {
  return curveSlices(points, spanUs).reduce((sum, d) => sum + d, 0);
}
export function curveMap(points: readonly SpeedPoint[], spanUs: number, durationUs: number): CurveTimeMap {
  const slices = curveSlices(points, spanUs);
  const scale = durationUs / slices.reduce((sum, d) => sum + d, 0);
  const knots: CurveKnot[] = [{ t_us: 0, c_us: 0 }];
  let t = 0;
  slices.forEach((d, i) => {
    t += d * scale;
    const last = i === slices.length - 1;
    knots.push({ t_us: last ? durationUs : Math.round(t), c_us: Math.round(spanUs * (i + 1) / slices.length) });
  });
  return { kind: 'Curve', offset_us: 0, knots };
}
/** The same shape over a new duration of the clip, `oldUs` long before. */
export function stretchCurve(map: CurveTimeMap, oldUs: number, newUs: number): CurveTimeMap {
  const scale = newUs / oldUs;
  return { kind: 'Curve', offset_us: Math.round(map.offset_us * scale),
    knots: map.knots.map(k => ({ t_us: Math.round(k.t_us * scale), c_us: k.c_us })) };
}
