// Shaders of the grading effects that no colour matrix can express: shadows,
// vibrance, color_balance and lut. Each is one `grade` function on a
// straight-alpha colour, written in GLSL and WGSL; `gradeSources` wraps it in
// the shared program (vertex stage, unpremultiply, neutral pass-through).
// The CPU twin the tests check is gradeReference.ts.
// Keep this module free of Pixi: it is plain strings.

export interface GradeShader {
  name: string;
  /// Uniform → initial value; a triplet is a vec3.
  uniforms: Record<string, number | readonly [number, number, number]>;
  /// Condition (on `u_*` names) under which the input goes out untouched.
  neutral: string;
  /// Declares the `uLut` texture.
  lut?: true;
  glsl: string;
  wgsl: string;
}

/// WGSL reads uniforms through the bound struct; the neutral test is written
/// once, in GLSL's spelling.
const wgslNames = (expression: string) => expression.replace(/\bu_/g, "gradeUniforms.u_");

export function gradeSources(shader: GradeShader): { glsl: string; wgsl: string } {
  const uniforms = Object.entries(shader.uniforms);
  const glsl = `#version 300 es
precision highp float;
in vec2 vTextureCoord;
out vec4 finalColor;
uniform sampler2D uTexture;
${shader.lut ? "uniform sampler2D uLut;\n" : ""}${uniforms.map(([k, v]) => `uniform ${typeof v === "number" ? "float" : "vec3"} ${k};`).join("\n")}
${shader.glsl}
void main() {
    vec4 src = textureLod(uTexture, vTextureCoord, 0.0);
    if (src.a < 0.0001 || (${shader.neutral})) {
        finalColor = src;
        return;
    }
    vec3 rgb = clamp(src.rgb / src.a, 0.0, 1.0);
    finalColor = vec4(clamp(grade(rgb), 0.0, 1.0) * src.a, src.a);
}
`;
  const wgsl = `
struct GlobalFilterUniforms {
  uInputSize: vec4<f32>,
  uInputPixel: vec4<f32>,
  uInputClamp: vec4<f32>,
  uOutputFrame: vec4<f32>,
  uGlobalFrame: vec4<f32>,
  uOutputTexture: vec4<f32>,
};
struct GradeUniforms {
${uniforms.map(([k, v]) => `  ${k}: ${typeof v === "number" ? "f32" : "vec3<f32>"},`).join("\n")}
};
@group(0) @binding(0) var<uniform> gfu: GlobalFilterUniforms;
@group(0) @binding(1) var uTexture: texture_2d<f32>;
@group(0) @binding(2) var uSampler: sampler;
@group(1) @binding(0) var<uniform> gradeUniforms: GradeUniforms;
${shader.lut ? "@group(1) @binding(1) var uLut: texture_2d<f32>;" : ""}
struct VSOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn mainVertex(@location(0) aPosition: vec2<f32>) -> VSOutput {
  var position = aPosition * gfu.uOutputFrame.zw + gfu.uOutputFrame.xy;
  position.x = position.x * (2.0 / gfu.uOutputTexture.x) - 1.0;
  position.y = position.y * (2.0 * gfu.uOutputTexture.z / gfu.uOutputTexture.y) - gfu.uOutputTexture.z;
  let uv = aPosition * (gfu.uOutputFrame.zw * gfu.uInputSize.zw);
  return VSOutput(vec4<f32>(position, 0.0, 1.0), uv);
}
${wgslNames(shader.wgsl)}
@fragment
fn mainFragment(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let src = textureSampleLevel(uTexture, uSampler, uv, 0.0);
  if (src.a < 0.0001 || (${wgslNames(shader.neutral)})) { return src; }
  let rgb = clamp(src.rgb / src.a, vec3<f32>(0.0), vec3<f32>(1.0));
  return vec4<f32>(clamp(grade(rgb), vec3<f32>(0.0), vec3<f32>(1.0)) * src.a, src.a);
}
`;
  return { glsl, wgsl };
}

/// The mirror of `highlights`: the same tone selector, moving only tones below
/// 0.55, with black and the join fixed. One gain for the three channels keeps
/// their ratios. The 2.4 lift and the 1.0 crush keep the curve monotonic.
export const SHADOWS_SHADER: GradeShader = {
  name: "shadows",
  uniforms: { u_amount: 0 },
  neutral: "u_amount == 0.0",
  glsl: `vec3 grade(vec3 c) {
    float peak = max(c.r, max(c.g, c.b));
    float tone = mix(dot(c, vec3(0.2126, 0.7152, 0.0722)), peak, 0.5);
    float high = 0.55;
    if (tone <= 0.0 || tone >= high) return c;
    float a = clamp(u_amount * 0.01, -1.0, 1.0);
    float k = a > 0.0 ? 2.4 * a : a;
    float s = 1.0 - tone / high;
    return c * min(1.0 + k * s * s, 1.0 / peak);
}`,
  wgsl: `fn grade(c: vec3<f32>) -> vec3<f32> {
  let peak = max(c.r, max(c.g, c.b));
  let tone = mix(dot(c, vec3<f32>(0.2126, 0.7152, 0.0722)), peak, 0.5);
  let high = 0.55;
  if (tone <= 0.0 || tone >= high) { return c; }
  let a = clamp(u_amount * 0.01, -1.0, 1.0);
  let k = select(a, 2.4 * a, a > 0.0);
  let s = 1.0 - tone / high;
  return c * min(1.0 + k * s * s, 1.0 / peak);
}`,
};

/// Saturation weighted by how muted the colour already is, so a boost leaves
/// vivid colours and does not push them out of range.
export const VIBRANCE_SHADER: GradeShader = {
  name: "vibrance",
  uniforms: { u_amount: 0 },
  neutral: "u_amount == 0.0",
  glsl: `vec3 grade(vec3 c) {
    float chroma = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
    float s = 1.0 + clamp(u_amount * 0.01, -1.0, 1.0) * (1.0 - chroma);
    return mix(vec3(dot(c, vec3(0.2126, 0.7152, 0.0722))), c, s);
}`,
  wgsl: `fn grade(c: vec3<f32>) -> vec3<f32> {
  let chroma = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
  let s = 1.0 + clamp(u_amount * 0.01, -1.0, 1.0) * (1.0 - chroma);
  return mix(vec3<f32>(dot(c, vec3<f32>(0.2126, 0.7152, 0.0722))), c, vec3<f32>(s));
}`,
};

export const COLOR_BALANCE_PARAMS = [
  "shadowsR", "shadowsG", "shadowsB",
  "midtonesR", "midtonesG", "midtonesB",
  "highlightsR", "highlightsG", "highlightsB",
] as const;

/// Lift, gamma and gain per channel: shadows move black and leave white, the
/// midtones bend the curve between fixed ends, highlights scale from black.
export const COLOR_BALANCE_SHADER: GradeShader = {
  name: "color-balance",
  uniforms: Object.fromEntries(COLOR_BALANCE_PARAMS.map((p) => [`u_${p}`, 0])),
  neutral: COLOR_BALANCE_PARAMS.map((p) => `u_${p} == 0.0`).join(" && "),
  glsl: `vec3 grade(vec3 c) {
    vec3 lift = vec3(u_shadowsR, u_shadowsG, u_shadowsB) * 0.002;
    vec3 gamma = exp2(vec3(u_midtonesR, u_midtonesG, u_midtonesB) * -0.01);
    vec3 gain = 1.0 + vec3(u_highlightsR, u_highlightsG, u_highlightsB) * 0.005;
    return pow(clamp((c + lift * (1.0 - c)) * gain, 0.0, 1.0), gamma);
}`,
  wgsl: `fn grade(c: vec3<f32>) -> vec3<f32> {
  let lift = vec3<f32>(u_shadowsR, u_shadowsG, u_shadowsB) * 0.002;
  let gamma = exp2(vec3<f32>(u_midtonesR, u_midtonesG, u_midtonesB) * -0.01);
  let gain = 1.0 + vec3<f32>(u_highlightsR, u_highlightsG, u_highlightsB) * 0.005;
  return pow(clamp((c + lift * (1.0 - c)) * gain, vec3<f32>(0.0), vec3<f32>(1.0)), gamma);
}`,
};

/// A 3D LUT stored as a size² × size texture (x = red + green·size, y = blue),
/// read by texel and interpolated over the tetrahedron the colour falls in.
/// Texel reads, not a sampler: filtering across a slice edge would mix
/// unrelated greens, and both backends then compute the same picture.
export const LUT_SHADER: GradeShader = {
  name: "lut",
  uniforms: { u_amount: 100, u_size: 0, u_domainMin: [0, 0, 0], u_domainMax: [1, 1, 1] },
  neutral: "u_size < 2.0 || u_amount == 0.0",
  lut: true,
  glsl: `vec3 lutAt(vec3 i) {
    return texelFetch(uLut, ivec2(int(i.r + i.g * u_size + 0.5), int(i.b + 0.5)), 0).rgb;
}
vec3 grade(vec3 c) {
    vec3 p = clamp((c - u_domainMin) / (u_domainMax - u_domainMin), 0.0, 1.0) * (u_size - 1.0);
    vec3 i = min(floor(p), vec3(u_size - 2.0));
    vec3 f = p - i;
    float hi = max(f.r, max(f.g, f.b));
    float lo = min(f.r, min(f.g, f.b));
    float mid = f.r + f.g + f.b - hi - lo;
    vec3 first = f.r >= f.g && f.r >= f.b ? vec3(1.0, 0.0, 0.0) : f.g >= f.b ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0);
    vec3 second = f.b <= f.r && f.b <= f.g ? vec3(1.0, 1.0, 0.0) : f.g <= f.r ? vec3(1.0, 0.0, 1.0) : vec3(0.0, 1.0, 1.0);
    vec3 graded = (1.0 - hi) * lutAt(i) + (hi - mid) * lutAt(i + first) + (mid - lo) * lutAt(i + second) + lo * lutAt(i + 1.0);
    return mix(c, graded, clamp(u_amount * 0.01, 0.0, 1.0));
}`,
  wgsl: `fn lutAt(i: vec3<f32>) -> vec3<f32> {
  return textureLoad(uLut, vec2<i32>(i32(i.r + i.g * u_size + 0.5), i32(i.b + 0.5)), 0).rgb;
}
fn grade(c: vec3<f32>) -> vec3<f32> {
  let p = clamp((c - u_domainMin) / (u_domainMax - u_domainMin), vec3<f32>(0.0), vec3<f32>(1.0)) * (u_size - 1.0);
  let i = min(floor(p), vec3<f32>(u_size - 2.0));
  let f = p - i;
  let hi = max(f.r, max(f.g, f.b));
  let lo = min(f.r, min(f.g, f.b));
  let mid = f.r + f.g + f.b - hi - lo;
  var first = vec3<f32>(0.0, 0.0, 1.0);
  if (f.r >= f.g && f.r >= f.b) { first = vec3<f32>(1.0, 0.0, 0.0); } else if (f.g >= f.b) { first = vec3<f32>(0.0, 1.0, 0.0); }
  var second = vec3<f32>(0.0, 1.0, 1.0);
  if (f.b <= f.r && f.b <= f.g) { second = vec3<f32>(1.0, 1.0, 0.0); } else if (f.g <= f.r) { second = vec3<f32>(1.0, 0.0, 1.0); }
  let graded = (1.0 - hi) * lutAt(i) + (hi - mid) * lutAt(i + first) + (mid - lo) * lutAt(i + second) + lo * lutAt(i + 1.0);
  return mix(c, graded, clamp(u_amount * 0.01, 0.0, 1.0));
}`,
};
