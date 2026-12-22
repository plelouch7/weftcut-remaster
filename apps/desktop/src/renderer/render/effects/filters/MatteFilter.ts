// Background removal: keeps the part of a video its matte covers (ADR 0206).
// The matte is small and blurry at its edge; the ramp decides where in that
// blur the cut falls and how soft it is.

import { BufferImageSource, defaultFilterVert, Filter, GlProgram, GpuProgram, Matrix, Texture, UniformGroup, type Sprite, type TextureSource } from "pixi.js";
import type { Matte } from "../../../../shared/effects/matte";
import type { StageableSprite } from "../../sprite/StageableSprite";
import { layerTarget } from "./MaskFilter";
import { pinUniformBuffer, releaseUniformBuffer } from "./uniformBufferResidency";

const fragment = `
in vec2 vTextureCoord;
out vec4 finalColor;
uniform sampler2D uTexture;
uniform sampler2D uMatte;
uniform mat3 uMatteMatrix;
uniform vec2 uRamp;
uniform float uReady;
void main() {
  vec2 p = clamp((uMatteMatrix * vec3(vTextureCoord, 1.0)).xy, 0.0, 1.0);
  float coverage = smoothstep(uRamp.x, uRamp.y, texture(uMatte, p).r);
  finalColor = texture(uTexture, vTextureCoord) * mix(1.0, coverage, uReady);
}`;
const source = `
struct GlobalFilterUniforms {
  uInputSize: vec4<f32>, uInputPixel: vec4<f32>, uInputClamp: vec4<f32>,
  uOutputFrame: vec4<f32>, uGlobalFrame: vec4<f32>, uOutputTexture: vec4<f32>,
};
struct MatteUniforms { uMatteMatrix: mat3x3<f32>, uRamp: vec2<f32>, uReady: f32 };
@group(0) @binding(0) var<uniform> gfu: GlobalFilterUniforms;
@group(0) @binding(1) var uTexture: texture_2d<f32>;
@group(0) @binding(2) var uSampler: sampler;
@group(1) @binding(0) var<uniform> matteUniforms: MatteUniforms;
@group(1) @binding(1) var uMatte: texture_2d<f32>;
@group(1) @binding(2) var uMatteSampler: sampler;
struct VSOutput { @builtin(position) position: vec4<f32>, @location(0) uv: vec2<f32> };
@vertex fn mainVertex(@location(0) aPosition: vec2<f32>) -> VSOutput {
  var p = aPosition * gfu.uOutputFrame.zw + gfu.uOutputFrame.xy;
  p.x = p.x * (2.0 / gfu.uOutputTexture.x) - 1.0;
  p.y = p.y * (2.0 * gfu.uOutputTexture.z / gfu.uOutputTexture.y) - gfu.uOutputTexture.z;
  return VSOutput(vec4(p, 0.0, 1.0), aPosition * (gfu.uOutputFrame.zw * gfu.uInputSize.zw));
}
@fragment fn mainFragment(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let u = matteUniforms;
  let p = clamp((u.uMatteMatrix * vec3(uv, 1.0)).xy, vec2<f32>(0.0), vec2<f32>(1.0));
  let coverage = smoothstep(u.uRamp.x, u.uRamp.y, textureSample(uMatte, uMatteSampler, p).r);
  return textureSample(uTexture, uSampler, uv) * mix(1.0, coverage, u.uReady);
}`;

/// Where the matte's 0..1 coverage starts and ends being visible. `edge` moves
/// the cut (negative eats into the subject), `softness` widens it; both in
/// percent. Kept inside 0..1, so sure background is always gone and sure
/// subject always whole.
export function matteRamp(edge: number, softness: number): [number, number] {
  const middle = 0.5 - Math.min(100, Math.max(-100, edge)) * 0.0045;
  const half = Math.max(0.01, Math.min(100, Math.max(0, softness)) / 200);
  return [Math.max(0, middle - half), Math.min(1, middle + half)];
}

export class MatteFilter extends Filter {
  private readonly matteUniforms;
  private target: Sprite | null = null;
  private matte: Matte | null = null;
  private drawn: { matte: Matte; index: number } | null = null;
  private texture: BufferImageSource | null = null;
  private readonly look = { edge: 0, softness: 0 };

  constructor() {
    const matteUniforms = new UniformGroup({
      uMatteMatrix: { value: new Matrix(), type: "mat3x3<f32>" },
      uRamp: { value: new Float32Array([0, 1]), type: "vec2<f32>" },
      uReady: { value: 0, type: "f32" },
    });
    super({
      glProgram: GlProgram.from({ vertex: defaultFilterVert, fragment, name: "matte-filter" }),
      gpuProgram: GpuProgram.from({ vertex: { source, entryPoint: "mainVertex" }, fragment: { source, entryPoint: "mainFragment" } }),
      resources: { matteUniforms, uMatte: Texture.WHITE.source, uMatteSampler: Texture.WHITE.source.style },
    });
    this.matteUniforms = matteUniforms;
  }

  applyParam(name: string, value: number): void {
    this.look[name as "edge" | "softness"] = value;
    this.matteUniforms.uniforms.uRamp.set(matteRamp(this.look.edge, this.look.softness));
  }

  /// Null passes the picture through: not analysed, or not loaded yet.
  setMatte(matte: Matte | null): void {
    this.matte = matte;
  }

  /// Picks the matte's picture for the video frame on screen. Every frame, after
  /// the sprite has its texture and transform. A matte of another media passes
  /// the picture through: its times mean nothing here.
  sync(sprite: StageableSprite, mediaId: string | null, framePtsUs: number | null): void {
    this.target = layerTarget(sprite);
    const matte = this.matte;
    const ready = matte !== null && this.target !== null && matte.media === mediaId && framePtsUs !== null;
    this.matteUniforms.uniforms.uReady = ready ? 1 : 0;
    if (!ready) return;
    const index = matte.indexAt(framePtsUs);
    if (this.drawn?.matte === matte && this.drawn.index === index) return;
    this.drawn = { matte, index };
    const coverage = matte.coverage(index);
    if (this.texture?.width === matte.width && this.texture.height === matte.height) {
      this.texture.resource = coverage;
      this.texture.update();
      return;
    }
    const old = this.texture;
    this.texture = new BufferImageSource({
      resource: coverage, width: matte.width, height: matte.height,
      format: "r8unorm", alphaMode: "no-premultiply-alpha", scaleMode: "linear",
    });
    this.bind(this.texture);
    old?.destroy();
  }

  private bind(texture: TextureSource): void {
    const r = this.resources as Record<string, unknown>;
    r.uMatte = texture;
    r.uMatteSampler = texture.style;
  }

  override apply(...args: Parameters<Filter["apply"]>): void {
    if (this.target) args[0].calculateSpriteMatrix(this.matteUniforms.uniforms.uMatteMatrix, this.target);
    super.apply(...args);
    pinUniformBuffer(this.matteUniforms);
  }

  override destroy(destroyPrograms = false): void {
    releaseUniformBuffer(this.matteUniforms);
    this.bind(Texture.WHITE.source);
    this.texture?.destroy();
    this.texture = null;
    super.destroy(destroyPrograms);
  }
}
