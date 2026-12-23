// Adjustment clips in the pixels of both renderers (ADR 0203): the effects reach
// every track under the clip, nothing above it, and a mask limits where.

import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { driveExport, invokeCmd, launchApp, newProject, rootSummary, tmpDir, waitForHook } from "./helpers/driver";

const CANVAS = { width: 320, height: 180, fpsNum: 30, fpsDen: 1 };
const SEG = 500_000;
const UNDER = [200, 100, 40] as const;
const OVER = [90, 180, 120] as const;
const rgba = ([r, g, b]: readonly [number, number, number]) => ({ r, g, b, a: 255 });

type Rgb = [number, number, number];
/// The frame's middle, and a point near its left edge.
function probe(input: string[], stdin?: Buffer): { centre: Rgb; edge: Rgb } {
  const rgb = execFileSync("ffmpeg", ["-v", "error", ...input, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    { input: stdin, maxBuffer: 4 * CANVAS.width * CANVAS.height });
  const at = (x: number) => { const i = (90 * CANVAS.width + x) * 3; return [...rgb.subarray(i, i + 3)] as Rgb; };
  return { centre: at(160), edge: at(20) };
}
const near = (got: Rgb, want: readonly number[], what: string) =>
  got.forEach((v, i) => expect(Math.abs(v - want[i]!), `${what}: got ${got}, want ${want}`).toBeLessThanOrEqual(8));
const grey = (got: Rgb, what: string) => {
  expect(Math.max(...got) - Math.min(...got), `${what}: got ${got}, want a grey`).toBeLessThanOrEqual(8);
  expect(Math.min(...got), `${what}: got ${got}, want a picture`).toBeGreaterThan(40);
};

test("an adjustment clip's effects reach what lies under it in preview and export", async () => {
  test.setTimeout(180_000);
  const { app, page } = await launchApp();
  try {
    await newProject(page, { parentFolder: tmpDir("weftcut-adjust-"), name: "adjust", canvas: CANVAS });
    const [base, adjust, above] = [await invokeCmd<string>(page, "add_track", {}), await invokeCmd<string>(page, "add_track", {}), await invokeCmd<string>(page, "add_track", {})];
    const colour = (trackId: string, seg: number, len: number, color: readonly [number, number, number], extra = {}) =>
      invokeCmd<string>(page, "add_color_layer", { trackId, tStartUs: seg * SEG, durationUs: len * SEG, color: rgba(color), ...extra });
    // Under segments 3 and 4 the picture is itself a crossfade.
    const from = await colour(base, 0, 4, UNDER);
    const to = await colour(base, 4, 3, UNDER);
    await invokeCmd(page, "add_transition", { fromLayerId: from, toLayerId: to, durationUs: SEG, kind: "Crossfade" });
    const adjustment = async (seg: number, effects: Array<[string, Record<string, number>]>) => {
      const layerId = await colour(adjust, seg, 1, UNDER, { adjustment: true });
      for (const [kind, params] of effects) {
        await invokeCmd(page, "add_effect", { layerId, kind });
        const layer = (await rootSummary<any>(page)).tracks.flatMap((t: any) => t.layers).find((l: any) => l.id === layerId);
        await invokeCmd(page, "update_effect", { layerId, effectId: layer.effects.at(-1).id,
          patch: { params: Object.fromEntries(Object.entries(params).map(([k, value]) => [k, { mode: "Static", value }])) } });
      }
      return layerId;
    };
    const DESATURATE: [string, Record<string, number>] = ["saturation", { amount: -100 }];
    const MASK: [string, Record<string, number>] = ["mask_rectangle", { width: 50, height: 50 }];
    await adjustment(0, [DESATURATE]);
    await adjustment(1, [DESATURATE, MASK]);
    await adjustment(2, [DESATURATE]);
    await colour(above, 2, 1, OVER, { width: 100 });
    await adjustment(3, [DESATURATE, MASK]);
    const blended = await adjustment(4, []);
    await invokeCmd(page, "update_layer_params", { layerId: blended, patch: { kind: "Color", blend_mode: "Multiply" } });

    const cases: Array<[string, number, (p: { centre: Rgb; edge: Rgb }, what: string) => void]> = [
      ["whole frame", 0, (p, w) => { grey(p.centre, w); grey(p.edge, w); }],
      ["masked", 1, (p, w) => { grey(p.centre, w); near(p.edge, UNDER, w); }],
      ["a clip above", 2, (p, w) => { grey(p.centre, w); near(p.edge, OVER, w); }],
      ["masked over a crossfade", 3, (p, w) => { grey(p.centre, w); near(p.edge, UNDER, w); }],
      ["blended with itself", 4, (p, w) => near(p.centre, UNDER.map((v) => (v * v) / 255), w)],
      ["past the clip", 5, (p, w) => near(p.centre, UNDER, w)],
    ];
    await waitForHook(page, "weftcutSeekUs");
    await expect.poll(() => page.evaluate(() => {
      try { (window as any).__weftcutTest.weftcutSeekUs(0); return true; } catch { return false; }
    }), { timeout: 30_000 }).toBe(true);
    for (const [what, seg, check] of cases) {
      const png = await page.evaluate(async (t) => {
        const hook = (window as any).__weftcutTest;
        hook.weftcutSeekUs(t);
        return (await hook.capturePreviewFramePng()) as string;
      }, (seg + 0.5) * SEG);
      check(probe(["-f", "png_pipe", "-i", "pipe:0"], Buffer.from(png, "base64")), `preview ${what}`);
    }
    const file = path.join(tmpDir("weftcut-adjust-out-"), "adjust.mp4");
    const { done } = await driveExport(page, { outputAbsPath: file }, { hook: "exportTimeline", timeout: 120_000 });
    if (!done.ok) throw new Error("export failed: " + done.error);
    for (const [what, seg, check] of cases) check(probe(["-ss", String((seg + 0.5) * SEG / 1e6), "-i", file]), `export ${what}`);
  } finally {
    await app.close();
  }
});
