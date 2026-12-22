import type { ContentTiming, ExactTime, TimeMap, TimingFields, TimeRatio } from '../shared/timeMapping';
import type { Keyframe } from '../shared/keyframe';
import { TimeMappingError } from '../shared/timeMapping';
import { addTime, approximateTime, compareTime, exactTime, floorTime, mapElapsed, mapElapsedUs, mapLocal, mappedTiming, mapRateAtUs, readExactTime, readTimeMap, shiftMap, subtractTime, UNIT_RATE, ZERO_TIME } from './timeMapping';

export interface TimedParams extends TimingFields {
  kind?: string;
  src_in_us?: number;
  src_out_us?: number;
}
export interface TimedLayer { params: TimedParams; t_start_us: number; t_end_us: number }

const IDENTITY: TimeMap = { kind: 'Affine', rate: UNIT_RATE };
export function layerMap(params: TimingFields | { kind: string }): TimeMap {
  return "time_map" in params && params.time_map ? readTimeMap(params.time_map) : IDENTITY;
}
/** The clip's one playback rate. A variable-speed clip has none: this is then
 *  the average over its whole curve, for labels; map a time with `contentAt` /
 *  `localAtContent`, and scale a drawing with `averageRate`. */
export function layerRate(params: TimingFields | { kind: string }): TimeRatio {
  const map = layerMap(params);
  if (map.kind === 'Affine') return map.rate;
  const a = map.knots[0]!, b = map.knots[map.knots.length - 1]!;
  return exactTime(b.c_us - a.c_us, b.t_us - a.t_us);
}
export function isVariableSpeed(params: TimingFields | { kind: string }): boolean { return layerMap(params).kind === 'Curve'; }
/** Whether the clip's sound differs from its media played straight. */
export function isRetimed(params: TimedParams): boolean {
  return isVariableSpeed(params) || layerRateNumber(params) !== 1 || params.source_phase !== undefined;
}
/** Source µs per timeline µs at one instant of the clip. */
export function rateAtUs(params: TimingFields | { kind: string }, localUs: number): number { return mapRateAtUs(layerMap(params), localUs); }
/** True when the layer's source window may reach past its media, the part outside
 *  playing as silence (ADR 0038): an un-retimed Audio layer, whose sample slip
 *  moves the window under fixed edges. A picture has no silence to show, and a
 *  retimed layer maps time through `time_map`, so both stay inside their media. */
export function padsWithSilence(params: { kind?: string; time_map?: unknown }): boolean {
  return params.kind === 'Audio' && !params.time_map;
}
export function layerRateNumber(params: TimingFields | { kind: string }): number { return approximateTime(layerRate(params)); }
export function sourceIn(params: TimedParams): ExactTime {
  return addTime(exactTime(params.content_window?.in_us ?? params.src_in_us ?? 0), params.source_phase?.in ?? ZERO_TIME);
}
export function sourceOut(layer: TimedLayer): ExactTime {
  const out = layer.params.content_window?.out_us ?? layer.params.src_out_us;
  return out === undefined ? contentAt(layer.params, exactTime(layer.t_end_us - layer.t_start_us))
    : addTime(exactTime(out), layer.params.source_phase?.out ?? ZERO_TIME);
}
export function contentAt(params: TimedParams, local: ExactTime): ExactTime {
  return addTime(sourceIn(params), mapElapsed(layerMap(params), local));
}
export function contentAtUs(params: TimedParams, localUs: number): number {
  // Render consumers can query a fractional composition clock. Preserve it
  // through nesting; authored integer/rational edits use contentAt directly.
  return approximateTime(sourceIn(params)) + mapElapsedUs(layerMap(params), localUs);
}
/** The source time whose picture a video clip shows at `localUs`: the latest
 *  frame starting at or before it. Clip edges, frame times and source stamps are
 *  each rounded to a whole µs, so a frame's own time can map just short of its
 *  stamp; reading one µs late on both the timeline and the source covers that.
 *  `clockRate` is the clip's composition clock: local µs per timeline µs.
 *  Twin of `Clock::pts` in `native/video/src/timing.rs`. */
export function pictureAtUs(params: TimedParams, localUs: number, clockRate = 1): number {
  return contentAtUs(params, localUs + clockRate) + 1;
}
export function localAtContent(params: TimedParams, content: ExactTime): ExactTime {
  return mapLocal(layerMap(params), subtractTime(content, sourceIn(params)));
}
/** One rate that lands both ends of the clip's window on its own ends.
 *  ponytail: a variable-speed clip's thumbnails, waveform and region bands are
 *  drawn at it, so between the ends they sit off their picture; draw one strip
 *  per knot span if that reads badly. */
export function averageRate(layer: TimedLayer): number {
  if (!isVariableSpeed(layer.params)) return layerRateNumber(layer.params);
  return approximateTime(subtractTime(sourceOut(layer), sourceIn(layer.params))) / (layer.t_end_us - layer.t_start_us);
}
/** Timeline µs the clip could still grow over its media: before its start, or
 *  past its end up to `mediaUs` of content. */
export function headRoomUs(params: TimedParams): number {
  const head = Math.max(0, approximateTime(sourceIn(params)));
  return isVariableSpeed(params) ? -approximateTime(localAtContent(params, ZERO_TIME)) : head / layerRateNumber(params);
}
export function tailRoomUs(layer: TimedLayer, mediaUs: number): number {
  const out = sourceOut(layer);
  if (!isVariableSpeed(layer.params)) return Math.max(0, (mediaUs - approximateTime(out)) / layerRateNumber(layer.params));
  if (compareTime(out, exactTime(mediaUs)) >= 0) return 0;
  // Floored a µs in: the curve rounds, and the window may not pass the media.
  return Math.max(0, approximateTime(localAtContent(layer.params, exactTime(mediaUs))) - (layer.t_end_us - layer.t_start_us) - 1);
}
/** Move one edge's source time with its timeline edge by `deltaUs`. Called
 *  before the timeline times change. */
export function moveSourceEdge(layer: TimedLayer, edge: 'In' | 'Out', deltaUs: number): void {
  const { params } = layer;
  if (edge === 'In') {
    const out = sourceOut(layer);
    writeSourceWindow(params, contentAt(params, exactTime(deltaUs)), out);
    shiftLayerMap(params, deltaUs);
    return;
  }
  const map = layerMap(params);
  const duration = layer.t_end_us - layer.t_start_us;
  const grown = map.kind === 'Affine' ? mapElapsed(map, exactTime(deltaUs))
    : subtractTime(mapElapsed(map, exactTime(duration + deltaUs)), mapElapsed(map, exactTime(duration)));
  writeSourceWindow(params, sourceIn(params), addTime(sourceOut(layer), grown));
}
/** The clip starts `deltaUs` later on its own clock; its speed curve stays put. */
export function shiftLayerMap(params: TimedParams, deltaUs: number): void {
  if (params.time_map?.kind === 'Curve') params.time_map = shiftMap(params.time_map, deltaUs);
}
export function layerContentTiming(layer: TimedLayer): ContentTiming {
  return mappedTiming(sourceIn(layer.params), sourceOut(layer), layerMap(layer.params));
}
export function splitExact(value: ExactTime): { whole: number; fraction: ExactTime } {
  const whole = floorTime(value);
  return { whole, fraction: subtractTime(value, exactTime(whole)) };
}
export function writeSourceWindow(params: TimedParams, start: ExactTime, end: ExactTime): void {
  const a = splitExact(start), b = splitExact(end);
  if (params.kind === 'VideoClip' || params.kind === 'Audio' || params.kind === 'CompositionRef') {
    params.src_in_us = a.whole; params.src_out_us = b.whole;
  } else {
    params.content_window = { in_us: a.whole, out_us: b.whole };
    if (params.kind === 'Motif') params.src_in_us = a.whole;
  }
  if (a.fraction.num || b.fraction.num) params.source_phase = { in: a.fraction, out: b.fraction };
  else delete params.source_phase;
}
export function writeLayerTiming(layer: TimedLayer, timing: ContentTiming): void {
  writeSourceWindow(layer.params, timing.content_in, timing.content_out);
  layer.params.time_map = readTimeMap(timing.time_map);
}
export function keyTimeExact(key: Pick<Keyframe<unknown>, 't_us' | 'time_fraction'>): ExactTime {
  return addTime(exactTime(key.t_us), key.time_fraction ?? ZERO_TIME);
}
export function writeKeyTime(key: Pick<Keyframe<unknown>, 't_us' | 'time_fraction'>, time: ExactTime): void {
  const split = splitExact(time);
  key.t_us = split.whole;
  key.time_fraction = split.fraction;
}
export function validateTimeFraction(value: ExactTime): void {
  const v = readExactTime(value);
  if (v.num < 0 || v.num >= v.den) throw new TimeMappingError('NonCanonical');
}
