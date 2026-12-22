import { defaultFilterVert, Filter, GlProgram, GpuProgram, Texture, UniformGroup, type TextureSource } from "pixi.js";
import { gradeSources, LUT_SHADER, type GradeShader } from "./gradeSources";
import { pinUniformBuffer, releaseUniformBuffer } from "./uniformBufferResidency";

/// Runs one `GradeShader`. A param `p` drives the uniform `u_p`.
export class GradeFilter extends Filter {
  protected readonly gradeUniforms: UniformGroup;

  constructor(shader: GradeShader) {
    const { glsl, wgsl } = gradeSources(shader);
    const gradeUniforms = new UniformGroup(Object.fromEntries(
      Object.entries(shader.uniforms).map(([k, v]) => [k, typeof v === "number"
        ? { value: v, type: "f32" as const }
        : { value: new Float32Array(v), type: "vec3<f32>" as const }]),
    ));
    super({
      gpuProgram: GpuProgram.from({
        vertex: { source: wgsl, entryPoint: "mainVertex" },
        fragment: { source: wgsl, entryPoint: "mainFragment" },
      }),
      glProgram: GlProgram.from({ vertex: defaultFilterVert, fragment: glsl, name: `${shader.name}-filter` }),
      resources: { gradeUniforms, ...(shader.lut ? { uLut: Texture.WHITE.source } : {}) },
    });
    this.gradeUniforms = gradeUniforms;
  }

  override apply(...args: Parameters<Filter["apply"]>): void {
    super.apply(...args);
    pinUniformBuffer(this.gradeUniforms);
  }

  override destroy(destroyPrograms = false): void {
    releaseUniformBuffer(this.gradeUniforms);
    super.destroy(destroyPrograms);
  }

  applyParam(name: string, value: number): void {
    (this.gradeUniforms.uniforms as Record<string, unknown>)[`u_${name}`] = value;
  }
}

/// A cube on the GPU (lutStore.ts owns it; a filter only borrows it).
export interface LutTexture {
  source: TextureSource;
  size: number;
  domainMin: readonly [number, number, number];
  domainMax: readonly [number, number, number];
}

export class LutFilter extends GradeFilter {
  private lut: LutTexture | null = null;

  constructor() {
    super(LUT_SHADER);
  }

  /// Null passes the picture through: no file chosen, or one not loaded yet.
  setLut(lut: LutTexture | null): void {
    if (lut === this.lut) return;
    this.lut = lut;
    const u = this.gradeUniforms.uniforms as { u_size: number; u_domainMin: Float32Array; u_domainMax: Float32Array };
    u.u_size = lut?.size ?? 0;
    u.u_domainMin.set(lut?.domainMin ?? [0, 0, 0]);
    u.u_domainMax.set(lut?.domainMax ?? [1, 1, 1]);
    (this.resources as Record<string, unknown>).uLut = lut?.source ?? Texture.WHITE.source;
  }
}
