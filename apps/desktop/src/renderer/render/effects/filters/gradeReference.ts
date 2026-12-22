// CPU twin of gradeSources.ts, on straight-alpha colours in 0–1: what the
// behaviour tests check, and what GPU pixels are compared with.
import type { CubeLut } from "../../../../shared/effects/cube";
import { REC709_LUMA } from "./colorMatrices";

export type Rgb = [number, number, number];

const unit = (v: number) => Math.max(0, Math.min(1, v));
const map = (c: Rgb, f: (v: number, i: number) => number): Rgb => [f(c[0], 0), f(c[1], 1), f(c[2], 2)];
const luma = (c: Rgb) => c[0] * REC709_LUMA[0] + c[1] * REC709_LUMA[1] + c[2] * REC709_LUMA[2];

export function shadowsReference(c: Rgb, amount: number): Rgb {
  const peak = Math.max(...c);
  const tone = (luma(c) + peak) / 2;
  if (amount === 0 || tone <= 0 || tone >= 0.55) return [...c];
  const a = Math.max(-1, Math.min(1, amount / 100));
  const s = 1 - tone / 0.55;
  const gain = Math.min(1 + (a > 0 ? 2.4 * a : a) * s * s, 1 / peak);
  return map(c, (v) => unit(v * gain));
}

export function vibranceReference(c: Rgb, amount: number): Rgb {
  const s = 1 + (amount / 100) * (1 - (Math.max(...c) - Math.min(...c)));
  const grey = luma(c);
  return map(c, (v) => unit(grey + (v - grey) * s));
}

export function colorBalanceReference(c: Rgb, zones: { shadows?: Rgb; midtones?: Rgb; highlights?: Rgb }): Rgb {
  const zero: Rgb = [0, 0, 0];
  const { shadows = zero, midtones = zero, highlights = zero } = zones;
  return map(c, (v, i) =>
    unit((v + shadows[i]! * 0.002 * (1 - v)) * (1 + highlights[i]! * 0.005)) ** 2 ** (midtones[i]! * -0.01));
}

export function lutReference(c: Rgb, lut: CubeLut, amount = 100): Rgb {
  const n = lut.size;
  const p = map(c, (v, i) => unit((v - lut.domainMin[i]!) / (lut.domainMax[i]! - lut.domainMin[i]!)) * (n - 1));
  const base = map(p, (v) => Math.min(Math.floor(v), n - 2));
  const f = map(p, (v, i) => v - base[i]!);
  // Walk from the cell's low corner to its high one, largest fraction first.
  const order = [0, 1, 2].sort((a, b) => f[b]! - f[a]!);
  const at = (corner: Rgb, i: number) => lut.data[(corner[0] + corner[1] * n + corner[2] * n * n) * 3 + i]!;
  const corner: Rgb = [...base];
  let previous = 1;
  const out: Rgb = [0, 0, 0];
  for (const axis of [...order, -1]) {
    const next = axis < 0 ? 0 : f[axis]!;
    for (let i = 0; i < 3; i++) out[i]! += (previous - next) * at(corner, i);
    if (axis >= 0) corner[axis]! += 1;
    previous = next;
  }
  return map(c, (v, i) => unit(v + (out[i]! - v) * (amount / 100)));
}
