import type { TFunction } from "i18next";

import type { FpsOption } from "../../shared/newProject";
import { STANDARD_HEIGHTS } from "../render/exportSettings";

/// The canvas vocabulary — size ladder, rate ladder, bounds, labels — shared by
/// the two surfaces that author a composition's canvas: the New Project dialog
/// (`startup/StartupScreen.tsx`) and Settings › Canvas (`settings/SettingsPanel.tsx`).
///
/// One module rather than two lists that "should" agree: a rate or size offered
/// at creation but not afterwards (or the reverse) is a trap, because the rate is
/// effectively a one-way choice — `set_composition { fps }` locks once the
/// timeline holds a layer (spec R2-D1).

export type VideoKind = "short" | "long";
export type CanvasSize = { width: number; height: number };

/// The shapes offered under each kind of video, the usual one first: choosing a
/// kind selects its first ratio. `id` indexes `canvas.ratio_note.*` in the locales.
export const CANVAS_RATIOS = [
  { id: "9_16", kind: "short", w: 9, h: 16 },
  { id: "4_5", kind: "short", w: 4, h: 5 },
  { id: "3_4", kind: "short", w: 3, h: 4 },
  { id: "1_1", kind: "short", w: 1, h: 1 },
  { id: "16_9", kind: "long", w: 16, h: 9 },
  { id: "4_3", kind: "long", w: 4, h: 3 },
  { id: "21_9", kind: "long", w: 21, h: 9 },
] as const satisfies ReadonlyArray<{ id: string; kind: VideoKind; w: number; h: number }>;
export type CanvasRatio = (typeof CANVAS_RATIOS)[number];

/// A ratio at a given SHORT side, so "1080" means 1920 × 1080 and 1080 × 1920
/// alike. The long side lands even (480 -> 854, not 853) because an odd dimension
/// would be silently shaved by the encoder's `makeEven` at export time.
function sizeAt(ratio: CanvasRatio, shortSide: number): CanvasSize {
  const exact = (shortSide * Math.max(ratio.w, ratio.h)) / Math.min(ratio.w, ratio.h);
  const longSide = 2 * Math.round(exact / 2);
  return ratio.w > ratio.h
    ? { width: longSide, height: shortSide }
    : { width: shortSide, height: longSide };
}

/// A ratio's sizes, largest first, on the ladder export offers as downscale
/// targets (`STANDARD_HEIGHTS`).
export function resolutionPresets(ratio: CanvasRatio): CanvasSize[] {
  return STANDARD_HEIGHTS.map((side) => sizeAt(ratio, side));
}

/// The offered ratio a size has, or undefined for any other shape. The tolerance
/// absorbs the even rounding above and stays far below the gap between two ratios.
export function ratioOf({ width, height }: CanvasSize): CanvasRatio | undefined {
  return CANVAS_RATIOS.find((r) => Math.abs((width * r.h) / (height * r.w) - 1) < 0.005);
}

export function videoKindOf(size: CanvasSize): VideoKind {
  return ratioOf(size)?.kind ?? (size.height >= size.width ? "short" : "long");
}

export function isPresetSize(size: CanvasSize): boolean {
  const ratio = ratioOf(size);
  return (
    ratio !== undefined &&
    resolutionPresets(ratio).some((p) => p.width === size.width && p.height === size.height)
  );
}

/// The sizes to list beside the current one. An off-list shape gets the 16:9
/// ladder, turned upright when the canvas is.
export function resolutionPresetsFor(size: CanvasSize): CanvasSize[] {
  const kind = videoKindOf(size);
  return resolutionPresets(ratioOf(size) ?? CANVAS_RATIOS.find((r) => r.kind === kind)!);
}

/// The same definition in another shape: 1920 × 1080 becomes 1080 × 1920. A size
/// off the ladder restarts at 1080.
export function withRatio(size: CanvasSize, ratio: CanvasRatio): CanvasSize {
  const side = Math.min(size.width, size.height);
  return sizeAt(ratio, STANDARD_HEIGHTS.find((h) => h === side) ?? 1080);
}

/// The authoring rules themselves — rate ladder, default, bounds, size check —
/// live in `shared/newProject.ts`, where MCP's `create_project` reads them too.
export {
  CANVAS_MAX,
  CANVAS_MIN,
  DEFAULT_CANVAS,
  FPS_OPTIONS,
  canvasSizeError,
  type FpsOption,
} from "../../shared/newProject";

/// Rounded for reading only — the exact rational is what travels over the wire
/// (30000/1001 is not 29.97 to ffmpeg). Trailing zeros trimmed: 29.970 -> 29.97.
export function formatFps(num: number, den: number): string {
  if (den === 1) return String(num);
  return (num / den).toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
}

/// The one rate label. `t` is a parameter rather than an import so this module
/// stays pure (and so a test can read the same label in either locale).
export function fpsLabel(f: FpsOption, t: TFunction): string {
  const rate = `${formatFps(f.num, f.den)} fps`;
  return f.noteKey ? `${rate} (${t(`canvas.fps_note.${f.noteKey}`)})` : rate;
}

/// The one size label. Dimensions, not a nickname: "1920 x 1080" is what the
/// custom fields below it read out, so the two never disagree.
export function resolutionLabel(p: { width: number; height: number }): string {
  return `${p.width} × ${p.height}`;
}
