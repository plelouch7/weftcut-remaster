// The LUTs this realm has read (assetStore.ts), by their file name in the
// project's `LUTs/` (src/main/state/lut.ts).

import { BufferImageSource } from "pixi.js";
import { parseCube } from "../../../shared/effects/cube";
import { createAssetStore } from "./assetStore";
import type { LutTexture } from "./filters/GradeFilter";

/// Half floats: both backends read them by texel, and 8 bits would band a
/// 10-bit export.
function upload(text: string): LutTexture {
  const { size, data, domainMin, domainMax } = parseCube(text);
  const texels = new Uint16Array(size ** 3 * 4);
  const view = new DataView(texels.buffer) as DataView & { setFloat16(at: number, value: number, little: boolean): void };
  for (let i = 0; i < size ** 3; i++) {
    for (let c = 0; c < 3; c++) view.setFloat16((i * 4 + c) * 2, data[i * 3 + c]!, true);
    view.setFloat16((i * 4 + 3) * 2, 1, true);
  }
  const source = new BufferImageSource({
    resource: texels, width: size * size, height: size,
    format: "rgba16float", alphaMode: "no-premultiply-alpha", scaleMode: "nearest",
  });
  return { source, size, domainMin, domainMax };
}

const store = createAssetStore<string, LutTexture>(upload);
export const setLutReader = store.setReader;
export const subscribeLuts = store.subscribe;
/// Throws `CubeError` on text that is not a LUT.
export const seedLut = store.seed;
export const lutTexture = store.get;
export const isLutMissing = store.isMissing;
