// Draws samples into one waveform lane: their extremes per column while several
// share a pixel, then the curve through them, then the samples as dots.
import type { WaveformLane } from "./TimelineWaveform";

/// Above this many samples to a px, a column's extremes say all a curve would.
const CURVE_MAX_SAMPLES_PER_PX = 2;
const DOT_MIN_PX_PER_SAMPLE = 4;
const DOT_PX = 2;

/// The lowest and highest sample of each column. A column also takes the first
/// sample of the next one: without it a steep wave falls apart into dashes.
export function columnExtremes(
  samples: Float32Array,
  columns: number,
  firstSample: number,
  samplesPerPx: number,
): { lo: Float32Array; hi: Float32Array } {
  const lo = new Float32Array(columns);
  const hi = new Float32Array(columns);
  for (let px = 0; px < columns; px++) {
    const from = Math.max(0, Math.floor(firstSample + px * samplesPerPx));
    const to = Math.min(samples.length - 1, Math.floor(firstSample + (px + 1) * samplesPerPx));
    if (to < from) continue;
    let low = Infinity;
    let high = -Infinity;
    for (let i = from; i <= to; i++) {
      low = Math.min(low, samples[i]!);
      high = Math.max(high, samples[i]!);
    }
    lo[px] = low;
    hi[px] = high;
  }
  return { lo, hi };
}

/// `winLoPx`/`winWidthPx` place `samples` on the strip, `tileStartPx` this
/// canvas.
export function drawPcmLane(
  ctx: CanvasRenderingContext2D,
  widthPx: number,
  { midY, ampPx }: WaveformLane,
  samples: Float32Array,
  tileStartPx: number,
  winLoPx: number,
  winWidthPx: number,
  color: string,
): void {
  if (samples.length === 0 || winWidthPx <= 0) return;
  const samplesPerPx = samples.length / winWidthPx;
  const firstSample = (tileStartPx - winLoPx) * samplesPerPx;
  // A float conform can hold samples past full scale; the lane cannot.
  const yOf = (v: number) => midY - Math.max(-1, Math.min(1, v)) * ampPx;
  ctx.fillStyle = color;

  if (samplesPerPx > CURVE_MAX_SAMPLES_PER_PX) {
    const { lo, hi } = columnExtremes(samples, widthPx, firstSample, samplesPerPx);
    for (let px = 0; px < widthPx; px++) {
      const top = yOf(hi[px]!);
      ctx.fillRect(px, top, 1, Math.max(1, yOf(lo[px]!) - top));
    }
    return;
  }

  const from = Math.max(0, Math.floor(firstSample) - 1);
  const to = Math.min(samples.length - 1, Math.ceil(firstSample + widthPx * samplesPerPx) + 1);
  const xOf = (i: number) => (i - firstSample) / samplesPerPx;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = from; i <= to; i++) ctx.lineTo(xOf(i), yOf(samples[i]!));
  ctx.stroke();
  if (1 / samplesPerPx < DOT_MIN_PX_PER_SAMPLE) return;
  for (let i = from; i <= to; i++) {
    ctx.fillRect(xOf(i) - DOT_PX / 2, yOf(samples[i]!) - DOT_PX / 2, DOT_PX, DOT_PX);
  }
}
