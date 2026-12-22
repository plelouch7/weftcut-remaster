// Mask: keeps the part of a layer inside a circle, a rectangle or one side of a
// linear gradient, with a soft edge. One shader behind the three `mask_*` kinds.
// Distances are in units of the layer's SHORT side, so a circle stays round and
// a proxy, whose texture is smaller, masks the same picture.

import { defaultFilterVert, Filter, GlProgram, GpuProgram, Matrix, UniformGroup, type Sprite, type ViewContainer } from "pixi.js";
import type { StageableSprite } from "../../sprite/StageableSprite";
import { pinUniformBuffer, releaseUniformBuffer } from "./uniformBufferResidency";

const SHAPES = { circle: 0, rectangle: 1, gradient: 2 } as const;
export type MaskShape = keyof typeof SHAPES;

// `ramp`: coverage at distance `d` inside an edge. The feather runs inward, so a
// rectangle at 100% with a feather is a soft border around the whole layer. `aa`
// is one output pixel. `area` keeps a shape thinner than a pixel, down to size 0,
// from leaving a visible dot or line.
const fragment = `
in vec2 vTextureCoord;
out vec4 finalColor;
uniform sampler2D uTexture;
uniform vec4 uInputPixel;
uniform mat3 uMaskMatrix;
uniform vec2 uAspect;
uniform vec2 uCenter;
uniform vec2 uHalf;
uniform vec2 uDir;
uniform float uFeather;
uniform float uInvert;
uniform float uShape;
float ramp(float d, float aa) {
  float t = clamp((d + aa * 0.5) / (uFeather + aa), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
float area(float halfSize, float aa) { return clamp(2.0 * halfSize / aa, 0.0, 1.0); }
void main() {
  vec2 p = ((uMaskMatrix * vec3(vTextureCoord, 1.0)).xy - uCenter) * uAspect;
  vec2 aa = max((abs(uMaskMatrix[0].xy) * uInputPixel.z + abs(uMaskMatrix[1].xy) * uInputPixel.w) * uAspect, vec2(0.0000001));
  float coverage;
  if (uShape < 0.5) {
    float len = length(p);
    float w = len > 0.0 ? dot(abs(p) / len, aa) : aa.x;
    coverage = ramp(uHalf.x - len, w) * area(uHalf.x, w);
  } else if (uShape < 1.5) {
    vec2 d = uHalf - abs(p);
    coverage = ramp(d.x, aa.x) * ramp(d.y, aa.y) * area(uHalf.x, aa.x) * area(uHalf.y, aa.y);
  } else {
    coverage = ramp(dot(p, uDir) + uFeather * 0.5, dot(abs(uDir), aa));
  }
  finalColor = texture(uTexture, vTextureCoord) * mix(coverage, 1.0 - coverage, uInvert);
}`;
const source = `
struct GlobalFilterUniforms {
  uInputSize: vec4<f32>, uInputPixel: vec4<f32>, uInputClamp: vec4<f32>,
  uOutputFrame: vec4<f32>, uGlobalFrame: vec4<f32>, uOutputTexture: vec4<f32>,
};
struct MaskUniforms {
  uMaskMatrix: mat3x3<f32>, uAspect: vec2<f32>, uCenter: vec2<f32>, uHalf: vec2<f32>, uDir: vec2<f32>,
  uFeather: f32, uInvert: f32, uShape: f32,
};
@group(0) @binding(0) var<uniform> gfu: GlobalFilterUniforms;
@group(0) @binding(1) var uTexture: texture_2d<f32>;
@group(0) @binding(2) var uSampler: sampler;
@group(1) @binding(0) var<uniform> maskUniforms: MaskUniforms;
struct VSOutput { @builtin(position) position: vec4<f32>, @location(0) uv: vec2<f32> };
@vertex fn mainVertex(@location(0) aPosition: vec2<f32>) -> VSOutput {
  var p = aPosition * gfu.uOutputFrame.zw + gfu.uOutputFrame.xy;
  p.x = p.x * (2.0 / gfu.uOutputTexture.x) - 1.0;
  p.y = p.y * (2.0 * gfu.uOutputTexture.z / gfu.uOutputTexture.y) - gfu.uOutputTexture.z;
  return VSOutput(vec4(p, 0.0, 1.0), aPosition * (gfu.uOutputFrame.zw * gfu.uInputSize.zw));
}
fn ramp(d: f32, aa: f32) -> f32 {
  let t = clamp((d + aa * 0.5) / (maskUniforms.uFeather + aa), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
fn area(halfSize: f32, aa: f32) -> f32 { return clamp(2.0 * halfSize / aa, 0.0, 1.0); }
@fragment fn mainFragment(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let u = maskUniforms;
  let p = ((u.uMaskMatrix * vec3(uv, 1.0)).xy - u.uCenter) * u.uAspect;
  let aa = max((abs(u.uMaskMatrix[0].xy) * gfu.uInputPixel.z + abs(u.uMaskMatrix[1].xy) * gfu.uInputPixel.w) * u.uAspect, vec2<f32>(0.0000001));
  var coverage: f32;
  if (u.uShape < 0.5) {
    let len = length(p);
    var w = aa.x;
    if (len > 0.0) { w = dot(abs(p) / len, aa); }
    coverage = ramp(u.uHalf.x - len, w) * area(u.uHalf.x, w);
  } else if (u.uShape < 1.5) {
    let d = u.uHalf - abs(p);
    coverage = ramp(d.x, aa.x) * ramp(d.y, aa.y) * area(u.uHalf.x, aa.x) * area(u.uHalf.y, aa.y);
  } else {
    coverage = ramp(dot(p, u.uDir) + u.uFeather * 0.5, dot(abs(u.uDir), aa));
  }
  return textureSample(uTexture, uSampler, uv) * mix(coverage, 1.0 - coverage, u.uInvert);
}`;

/// What `calculateSpriteMatrix` needs to map filter UVs into the layer's own
/// 0..1 frame, or null while it has no size. Text and Color layers are no
/// Sprite, so this carries just the fields it reads.
export function layerTarget(sprite: StageableSprite): Sprite | null {
  const node = sprite.displayObject as ViewContainer;
  const b = node.bounds;
  const { x, y, width, height } = sprite.localFrame?.()
    ?? { x: b.minX, y: b.minY, width: b.maxX - b.minX, height: b.maxY - b.minY };
  if (!(width > 0 && height > 0)) return null;
  return {
    get worldTransform() { return node.worldTransform; },
    get renderGroup() { return node.renderGroup; },
    get parentRenderGroup() { return node.parentRenderGroup; },
    texture: { orig: { width, height } },
    anchor: { x: -x / width, y: -y / height },
  } as unknown as Sprite;
}

export class MaskFilter extends Filter {
  private readonly maskUniforms;
  private target: Sprite | null = null;
  /// Rectangle width and height in percent of the layer's own; the shader's
  /// half extents also depend on the aspect, which `sync` supplies.
  private readonly percent = { width: 100, height: 100 };

  constructor(private readonly shape: MaskShape) {
    const maskUniforms = new UniformGroup({
      uMaskMatrix: { value: new Matrix(), type: "mat3x3<f32>" },
      uAspect: { value: new Float32Array([1, 1]), type: "vec2<f32>" },
      uCenter: { value: new Float32Array([0.5, 0.5]), type: "vec2<f32>" },
      uHalf: { value: new Float32Array([0.5, 0.5]), type: "vec2<f32>" },
      uDir: { value: new Float32Array([1, 0]), type: "vec2<f32>" },
      uFeather: { value: 0, type: "f32" },
      uInvert: { value: 0, type: "f32" },
      uShape: { value: SHAPES[shape], type: "f32" },
    });
    super({
      glProgram: GlProgram.from({ vertex: defaultFilterVert, fragment, name: "mask-filter" }),
      gpuProgram: GpuProgram.from({ vertex: { source, entryPoint: "mainVertex" }, fragment: { source, entryPoint: "mainFragment" } }),
      resources: { maskUniforms },
    });
    this.maskUniforms = maskUniforms;
  }

  applyParam(name: string, value: number): void {
    const u = this.maskUniforms.uniforms;
    switch (name) {
      case "x": u.uCenter[0] = value / 100; break;
      case "y": u.uCenter[1] = value / 100; break;
      case "size": u.uHalf[0] = value / 200; break;
      case "width": case "height": this.percent[name] = value; break;
      case "angle": {
        const rad = (value * Math.PI) / 180;
        u.uDir[0] = Math.cos(rad);
        u.uDir[1] = Math.sin(rad);
        break;
      }
      case "feather": u.uFeather = Math.max(0, value) / 100; break;
      case "invert": u.uInvert = Math.min(1, Math.max(0, value)); break;
    }
  }

  /// Point the mask at the layer it is drawn on. Every frame, after the sprite
  /// has its texture and transform and the params are applied.
  sync(sprite: StageableSprite): void {
    const target = layerTarget(sprite);
    if (!target) return;
    this.target = target;
    const { width, height } = target.texture.orig;
    const u = this.maskUniforms.uniforms, short = Math.min(width, height);
    u.uAspect[0] = width / short;
    u.uAspect[1] = height / short;
    if (this.shape === "rectangle") {
      u.uHalf[0] = (this.percent.width / 200) * u.uAspect[0]!;
      u.uHalf[1] = (this.percent.height / 200) * u.uAspect[1]!;
    }
  }

  override apply(...args: Parameters<Filter["apply"]>): void {
    if (this.target) args[0].calculateSpriteMatrix(this.maskUniforms.uniforms.uMaskMatrix, this.target);
    super.apply(...args);
    pinUniformBuffer(this.maskUniforms);
  }

  override destroy(destroyPrograms = false): void {
    releaseUniformBuffer(this.maskUniforms);
    super.destroy(destroyPrograms);
  }
}
