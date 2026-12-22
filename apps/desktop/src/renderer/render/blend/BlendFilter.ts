// A layer's blend mode, as the last filter of its chain: it reads the picture
// already composited under the layer. Colours blend as encoded, the way
// opacity does here.
//
// The output is premultiplied source-over INPUT, not the finished composite.
// Pixi still draws it over the backdrop with ONE, ONE_MINUS_SRC_ALPHA, and
//   S = As * ((1 - Ab) * Cs + Ab * B(Cb, Cs)),  alpha As
// makes that draw land the W3C result at every backdrop alpha, including the
// transparent texture of a Group, where every mode is Normal.

import { defaultFilterVert, Filter, GlProgram, GpuProgram, Texture, UniformGroup } from "pixi.js";
import type { Renderer } from "pixi.js";
import { BLEND_MODES, type BlendMode } from "../../../shared/blendMode";
import { pinUniformBuffer, releaseUniformBuffer } from "../effects/filters/uniformBufferResidency";

const id = (mode: BlendMode): string => `${BLEND_MODES.indexOf(mode)}.0`;

/// The mode switch, in the syntax GLSL and WGSL share once `VEC` is named.
const switchBody = (VEC: string): string => `
  if (m == ${id("Darken")}) { return min(b, s); }
  if (m == ${id("Multiply")}) { return b * s; }
  if (m == ${id("Lighten")}) { return max(b, s); }
  if (m == ${id("Screen")}) { return b + s - b * s; }
  if (m == ${id("Add")}) { return min(b + s, ${VEC}(1.0)); }
  if (m == ${id("Overlay")}) { return mix(2.0 * b * s, ${VEC}(1.0) - 2.0 * (${VEC}(1.0) - b) * (${VEC}(1.0) - s), step(${VEC}(0.5), b)); }
  if (m == ${id("Difference")}) { return abs(b - s); }
  return s;`;

const fragment = `
in vec2 vTextureCoord;
out vec4 finalColor;
uniform sampler2D uTexture;
uniform sampler2D uBackTexture;
uniform vec4 uModes;
vec3 blendWith(float m, vec3 b, vec3 s) {${switchBody("vec3")}
}
void main() {
  vec4 front = texture(uTexture, vTextureCoord);
  vec4 back = texture(uBackTexture, vTextureCoord);
  vec3 s = front.rgb / max(front.a, 0.00001);
  vec3 b = back.rgb / max(back.a, 0.00001);
  vec3 mixed = mix(blendWith(uModes.x, b, s), blendWith(uModes.y, b, s), uModes.z);
  finalColor = vec4(mix(s, mixed, back.a) * front.a, front.a);
}`;

const source = `
struct GlobalFilterUniforms {
  uInputSize: vec4<f32>, uInputPixel: vec4<f32>, uInputClamp: vec4<f32>,
  uOutputFrame: vec4<f32>, uGlobalFrame: vec4<f32>, uOutputTexture: vec4<f32>,
};
struct BlendUniforms { uModes: vec4<f32> };
@group(0) @binding(0) var<uniform> gfu: GlobalFilterUniforms;
@group(0) @binding(1) var uTexture: texture_2d<f32>;
@group(0) @binding(2) var uSampler: sampler;
@group(0) @binding(3) var uBackTexture: texture_2d<f32>;
@group(1) @binding(0) var<uniform> blendUniforms: BlendUniforms;
struct VSOutput { @builtin(position) position: vec4<f32>, @location(0) uv: vec2<f32> };
@vertex fn mainVertex(@location(0) aPosition: vec2<f32>) -> VSOutput {
  var p = aPosition * gfu.uOutputFrame.zw + gfu.uOutputFrame.xy;
  p.x = p.x * (2.0 / gfu.uOutputTexture.x) - 1.0;
  p.y = p.y * (2.0 * gfu.uOutputTexture.z / gfu.uOutputTexture.y) - gfu.uOutputTexture.z;
  return VSOutput(vec4(p, 0.0, 1.0), aPosition * (gfu.uOutputFrame.zw * gfu.uInputSize.zw));
}
fn blendWith(m: f32, b: vec3<f32>, s: vec3<f32>) -> vec3<f32> {${switchBody("vec3<f32>")}
}
@fragment fn mainFragment(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let front = textureSample(uTexture, uSampler, uv);
  let back = textureSample(uBackTexture, uSampler, uv);
  let s = front.rgb / max(front.a, 0.00001);
  let b = back.rgb / max(back.a, 0.00001);
  let modes = blendUniforms.uModes;
  let mixed = mix(blendWith(modes.x, b, s), blendWith(modes.y, b, s), modes.z);
  return vec4<f32>(mix(s, mixed, back.a) * front.a, front.a);
}`;

export class BlendFilter extends Filter {
  private readonly blendUniforms: UniformGroup<{ uModes: { value: Float32Array; type: "vec4<f32>" } }>;

  constructor(renderer: Renderer | undefined) {
    const blendUniforms = new UniformGroup({
      uModes: { value: new Float32Array(4), type: "vec4<f32>" as const },
    });
    super({
      glProgram: GlProgram.from({ vertex: defaultFilterVert, fragment, name: "blend-filter" }),
      gpuProgram: GpuProgram.from({
        vertex: { source, entryPoint: "mainVertex" },
        fragment: { source, entryPoint: "mainFragment" },
      }),
      resources: { blendUniforms, uBackTexture: Texture.EMPTY },
      blendRequired: true,
      resolution: "inherit",
      antialias: "inherit",
    });
    this.blendUniforms = blendUniforms;
    // WebGL cannot read its own canvas back, so Pixi skips such a filter until
    // the stage renders through a back buffer. That costs one extra full-frame
    // draw, so it is switched on by the first blended layer and not at init.
    if (renderer && "backBuffer" in renderer) renderer.backBuffer.useBackBuffer = true;
  }

  /// Blend with `from`; during a transition, `mix` of the way to `to`.
  sync(from: BlendMode, to: BlendMode = from, mix = 0): this {
    this.blendUniforms.uniforms.uModes.set([BLEND_MODES.indexOf(from), BLEND_MODES.indexOf(to), mix, 0]);
    return this;
  }

  override apply(...args: Parameters<Filter["apply"]>): void {
    super.apply(...args);
    pinUniformBuffer(this.blendUniforms);
  }

  override destroy(destroyPrograms = false): void {
    releaseUniformBuffer(this.blendUniforms);
    super.destroy(destroyPrograms);
  }
}
