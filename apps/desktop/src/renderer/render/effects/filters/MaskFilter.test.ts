// @vitest-environment jsdom
import { Matrix, type Sprite } from "pixi.js";
import { describe, expect, it } from "vitest";
import type { StageableSprite } from "../../sprite/StageableSprite";
import { MaskFilter } from "./MaskFilter";

const uniforms = (f: MaskFilter) =>
  (f.resources as { maskUniforms: { uniforms: Record<string, Float32Array & number> } }).maskUniforms.uniforms;

/// A staged node whose own bounds run from (minX, minY), `w` × `h`.
const staged = (minX: number, minY: number, w: number, h: number, localFrame?: StageableSprite["localFrame"]) => ({
  displayObject: { bounds: { minX, minY, maxX: minX + w, maxY: minY + h }, worldTransform: new Matrix() },
  stageReady: true,
  ...(localFrame ? { localFrame } : {}),
}) as unknown as StageableSprite;

/// The sprite-shaped target the filter hands to Pixi on `apply`.
function targetOf(f: MaskFilter): Sprite {
  let target: Sprite | null = null;
  f.apply({
    calculateSpriteMatrix: (_: Matrix, s: Sprite) => { target = s; },
    applyFilter: () => {},
  } as never, null as never, null as never, false);
  return target!;
}

describe("MaskFilter", () => {
  it("keeps the same geometry for a proxy and its original", () => {
    const at = (w: number, h: number) => {
      const f = new MaskFilter("rectangle");
      f.applyParam("width", 50);
      f.applyParam("height", 100);
      f.applyParam("feather", 10);
      f.sync(staged(0, 0, w, h));
      const u = uniforms(f);
      return [...u.uAspect!, ...u.uHalf!, u.uFeather];
    };
    expect(at(960, 540)).toEqual(at(3840, 2160));
  });

  it("measures a circle against the shorter side, whichever it is", () => {
    const f = new MaskFilter("circle");
    f.applyParam("size", 100);
    f.sync(staged(0, 0, 400, 200));
    expect([...uniforms(f).uAspect!]).toEqual([2, 1]);
    f.sync(staged(0, 0, 200, 400));
    expect([...uniforms(f).uAspect!]).toEqual([1, 2]);
    expect(uniforms(f).uHalf![0]).toBe(0.5);
  });

  it("frames a node whose origin is not its corner, and prefers the layer's own rectangle", () => {
    const f = new MaskFilter("circle");
    f.sync(staged(-50, -20, 200, 100));
    expect(targetOf(f).anchor).toEqual({ x: 0.25, y: 0.2 });
    f.sync(staged(-50, -20, 200, 100, () => ({ x: -100, y: -100, width: 400, height: 200 })));
    expect(targetOf(f).anchor).toEqual({ x: 0.25, y: 0.5 });
    expect(targetOf(f).texture.orig).toEqual({ width: 400, height: 200 });
  });
});
