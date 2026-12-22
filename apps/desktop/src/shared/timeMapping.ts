/** Exact microseconds (or a dimensionless ratio). Canonical JSON: reduced,
 * positive denominator, both components safe integers; zero is always 0/1.
 * Arithmetic lives in weftcut-eval, through renderer/timeMapping.ts. */
export interface ExactTime {
  readonly num: number;
  readonly den: number;
}

export type TimeRatio = ExactTime;

export interface AffineTimeMap {
  readonly kind: 'Affine';
  readonly rate: TimeRatio;
}

/** One corner of a variable-speed map: `c_us` of content has played `t_us`
 *  after the first knot. Whole µs, so the map stays exact without the rates
 *  between knots ever being stored. */
export interface CurveKnot { readonly t_us: number; readonly c_us: number }

/** Variable speed (ADR 0201): straight between knots, both coordinates strictly
 *  rising, extended past either end at that end's speed. `offset_us` is where
 *  the clip's own start sits on the knots' clock, so a trim or a split moves it
 *  and never rewrites a knot. */
export interface CurveTimeMap {
  readonly kind: 'Curve';
  readonly offset_us: number;
  readonly knots: CurveKnot[];
}

export type TimeMap = AffineTimeMap | CurveTimeMap;

export const MAX_CURVE_KNOTS = 256;

/** A speed at a fraction (0..1) of the selected content; straight between. */
export interface SpeedPoint { readonly at: number; readonly speed: number }
export const MIN_CURVE_SPEED = 0.05;
export const MAX_CURVE_SPEED = 20;
export const MAX_SPEED_POINTS = 16;

/** Content is unwrapped: an animated image takes the modulo only at sampling.
 * Neither this window nor its origin is rounded at a split or Group boundary. */
export interface ContentTiming {
  readonly time_map: TimeMap;
  readonly content_in: ExactTime;
  readonly content_out: ExactTime;
}

export interface ExactRange {
  readonly start: ExactTime;
  readonly end: ExactTime;
}

export type RetimeTarget =
  | { readonly kind: 'Rate'; readonly value: TimeRatio }
  | { readonly kind: 'Duration'; readonly duration_us: number }
  | { readonly kind: 'Curve'; readonly points: readonly SpeedPoint[] };

export type FrameInterpolation =
  | { readonly kind: 'FrameSampling' }
  | { readonly kind: 'FrameBlending' }
  | { readonly kind: 'OpticalFlow' };

/** Integer microseconds plus a proper fractional remainder form ONE exact
 * coordinate. Omitted remainders are zero; no second floating-point clock. */
export interface TimingFields {
  time_map?: TimeMap;
  source_phase?: { in: ExactTime; out: ExactTime };
  /** Unwrapped window for content without the media src_in/src_out fields. */
  content_window?: { in_us: number; out_us: number };
  fade_phase?: { in: ExactTime; out: ExactTime };
  preserve_pitch?: boolean;
  frame_interpolation?: FrameInterpolation;
}

export type TimeMappingErrorCode =
  | 'InvalidNumber'
  | 'ZeroDenominator'
  | 'Overflow'
  | 'NonCanonical'
  | 'NonPositiveRate'
  | 'InvalidRange'
  | 'UnknownTimeMap';

export class TimeMappingError extends Error {
  constructor(readonly code: TimeMappingErrorCode) {
    super(code);
    this.name = 'TimeMappingError';
  }
}
