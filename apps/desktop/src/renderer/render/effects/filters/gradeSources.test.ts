// @vitest-environment node
import { describe, expect, it } from "vitest";
import { parseCube } from "../../../../shared/effects/cube";
import { colorBalanceReference, lutReference, shadowsReference, vibranceReference, type Rgb } from "./gradeReference";
import { COLOR_BALANCE_PARAMS, COLOR_BALANCE_SHADER, gradeSources, LUT_SHADER, SHADOWS_SHADER, VIBRANCE_SHADER } from "./gradeSources";
import { VISUAL_EFFECT_PARAMS } from "../../../../shared/effects/params";

const COLOURS: Rgb[] = [[0, 0, 0], [1, 1, 1], [0.5, 0.5, 0.5], [0.9, 0.2, 0.1], [0.1, 0.12, 0.3], [0.3, 0.7, 0.65]];
const close = (a: Rgb, b: Rgb) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, 6));
const grey = (v: number): Rgb => [v, v, v];

describe("shadows", () => {
  it("fixes black, the join and everything above it, at every amount", () => {
    for (const amount of [-100, -30, 30, 100]) for (const v of [0, 0.55, 0.7, 1]) close(shadowsReference(grey(v), amount), grey(v));
  });

  it("keeps tone order and direction over the whole range", () => {
    const failures: string[] = [];
    for (const amount of [-100, -50, 50, 100]) {
      let last = 0;
      for (let i = 1; i <= 1024; i++) {
        const v = i / 1024;
        const [r] = shadowsReference(grey(v), amount);
        if (!(r >= last - 1e-12)) failures.push(`${amount} at ${v}: order`);
        if (amount > 0 ? !(r >= v - 1e-12) : !(r <= v + 1e-12)) failures.push(`${amount} at ${v}: direction`);
        last = r;
      }
    }
    expect(failures).toEqual([]);
  });

  it("keeps channel ratios", () => {
    const [r, g, b] = shadowsReference([0.2, 0.1, 0.05], 60);
    expect(r / g).toBeCloseTo(2, 9);
    expect(g / b).toBeCloseTo(2, 9);
  });
});

describe("vibrance", () => {
  const chroma = (c: Rgb) => Math.max(...c) - Math.min(...c);
  it("leaves greys, and strengthens a muted colour more than a vivid one", () => {
    close(vibranceReference(grey(0.4), 100), grey(0.4));
    const muted: Rgb = [0.5, 0.4, 0.4];
    const vivid: Rgb = [0.9, 0.2, 0.2];
    expect(chroma(vibranceReference(muted, 50)) / chroma(muted)).toBeGreaterThan(chroma(vibranceReference(vivid, 50)) / chroma(vivid));
    expect(chroma(vibranceReference(muted, -50))).toBeLessThan(chroma(muted));
  });
});

describe("color_balance", () => {
  it("moves each zone's own end: shadows leave white, highlights leave black, midtones leave both", () => {
    expect(colorBalanceReference([0, 0, 0], { shadows: [100, 0, 0] })[0]).toBeGreaterThan(0);
    close(colorBalanceReference([1, 1, 1], { shadows: [100, -100, 40] }), [1, 1, 1]);
    close(colorBalanceReference([0, 0, 0], { highlights: [100, -100, 40] }), [0, 0, 0]);
    expect(colorBalanceReference([1, 1, 1], { highlights: [0, 0, -100] })[2]).toBeLessThan(1);
    for (const end of [grey(0), grey(1)]) close(colorBalanceReference(end, { midtones: [100, -100, 40] }), end);
    const [r, g, b] = colorBalanceReference(grey(0.5), { midtones: [50, -50, 0] });
    expect(r).toBeGreaterThan(0.5);
    expect(g).toBeLessThan(0.5);
    expect(b).toBeCloseTo(0.5, 9);
  });
});

describe("lut", () => {
  const make = (n: number, f: (c: Rgb) => Rgb, head = "") => parseCube(`${head}LUT_3D_SIZE ${n}\n${Array.from({ length: n ** 3 }, (_, i) =>
    f([i % n, Math.floor(i / n) % n, Math.floor(i / (n * n))].map((v) => v / (n - 1)) as Rgb).join(" ")).join("\n")}`);

  it("interpolates any affine grade exactly, whatever the cube's size", () => {
    const invert = (c: Rgb): Rgb => [1 - c[2], c[0], 0.5 * c[1] + 0.25];
    for (const n of [2, 3, 17]) for (const c of COLOURS) close(lutReference(c, make(n, invert)), invert(c));
  });

  it("scales with the amount and reads through the domain", () => {
    const black = make(2, () => [0, 0, 0]);
    close(lutReference([0.8, 0.4, 0.2], black, 50), [0.4, 0.2, 0.1]);
    // Over a 0–2 domain, input 1 is the middle of the cube.
    close(lutReference([1, 1, 1], make(3, (c) => c, "DOMAIN_MAX 2 2 2\n")), [0.5, 0.5, 0.5]);
  });
});

describe("shader sources", () => {
  const SHADERS = { shadows: SHADOWS_SHADER, vibrance: VIBRANCE_SHADER, color_balance: COLOR_BALANCE_SHADER, lut: LUT_SHADER };

  it("declares a uniform for every catalog param, in both languages", () => {
    for (const [kind, shader] of Object.entries(SHADERS)) {
      const { glsl, wgsl } = gradeSources(shader);
      expect(glsl.startsWith("#version 300 es\nprecision highp float;"), kind).toBe(true);
      for (const param of Object.keys(VISUAL_EFFECT_PARAMS[kind]!)) {
        expect(glsl).toContain(`uniform float u_${param};`);
        expect(wgsl).toContain(`  u_${param}: f32,`);
      }
      // A bare `u_x` in WGSL is an undeclared name.
      expect(wgsl.split("};").slice(2).join("};"), kind).not.toMatch(/(?<!gradeUniforms\.)\bu_/);
    }
    expect([...COLOR_BALANCE_PARAMS]).toEqual(Object.keys(VISUAL_EFFECT_PARAMS.color_balance!));
  });
});
