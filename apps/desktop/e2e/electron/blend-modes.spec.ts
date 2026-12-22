// Blend modes in the pixels of both renderers: the preview (WebGPU where the
// machine has it) and the export Worker, each against the colour the mode's own
// formula gives (docs/render.md § Boundaries).

import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { driveExport, invokeCmd, launchApp, newProject, summary, tmpDir, waitForHook } from "./helpers/driver";

const CANVAS = { width: 320, height: 180, fpsNum: 30, fpsDen: 1 };
const SEGMENT_US = 500_000;
/// Two colours on opposite sides of the middle in every channel, so no two
/// modes give one answer.
const UNDER = [200, 100, 40] as const;
const OVER = [90, 180, 120] as const;
const rgba = ([r, g, b]: readonly [number, number, number]) => ({ r, g, b, a: 255 });

const FORMULA: Record<string, (b: number, s: number) => number> = {
  Normal: (_b, s) => s,
  Darken: (b, s) => Math.min(b, s),
  Multiply: (b, s) => b * s,
  Lighten: (b, s) => Math.max(b, s),
  Screen: (b, s) => b + s - b * s,
  Add: (b, s) => Math.min(1, b + s),
  Overlay: (b, s) => (b < 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s)),
  Difference: (b, s) => Math.abs(b - s),
};
const MODES = Object.keys(FORMULA);
const expected = (mode: string) => UNDER.map((b, i) => 255 * FORMULA[mode]!(b / 255, OVER[i]! / 255));

/// The centre pixel of the first frame ffmpeg decodes with `input`.
function centre(input: string[], stdin?: Buffer): number[] {
  const rgb = execFileSync(
    "ffmpeg",
    ["-v", "error", ...input, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    { input: stdin, maxBuffer: 4 * CANVAS.width * CANVAS.height },
  );
  const at = (90 * CANVAS.width + 160) * 3;
  return [...rgb.subarray(at, at + 3)];
}

function expectColour(got: number[], want: number[], what: string): void {
  // Video range and 4:2:0 chroma round a flat colour by a few codes; the modes
  // are tens of codes apart.
  got.forEach((v, i) => expect(Math.abs(v - want[i]!), `${what}: got ${got}, want ${want.map(Math.round)}`).toBeLessThanOrEqual(8));
}

test("every blend mode reaches the preview and the exported file, and only what lies under it blends", async () => {
  test.setTimeout(180_000);
  const { app, page } = await launchApp();
  try {
    await newProject(page, { parentFolder: tmpDir("weftcut-blend-"), name: "blend", canvas: CANVAS });
    const total = (MODES.length + 5) * SEGMENT_US;
    const under = await invokeCmd<string>(page, "add_track", {});
    const over = await invokeCmd<string>(page, "add_track", {});
    await invokeCmd(page, "add_color_layer", { trackId: under, tStartUs: 0, durationUs: total, color: rgba(UNDER) });
    for (const [i, mode] of [...MODES, "Multiply"].entries()) {
      const id = await invokeCmd<string>(page, "add_color_layer", {
        trackId: over, tStartUs: i * SEGMENT_US, durationUs: SEGMENT_US, color: rgba(OVER),
      });
      await invokeCmd(page, "update_layer_params", { layerId: id, patch: { kind: "Color", blend_mode: mode } });
      // The last one alone in a Group: nothing is under it there.
      if (i === MODES.length) await invokeCmd(page, "groups_create", { layerIds: [id], label: null });
    }
    // Two more Multiply layers meeting in a crossfade: both sides have the same
    // colour and mode, so nothing may change while it plays.
    const cutUs = (MODES.length + 3) * SEGMENT_US;
    const sides: string[] = [];
    for (const start of [cutUs - 2 * SEGMENT_US, cutUs]) {
      const id = await invokeCmd<string>(page, "add_color_layer", {
        trackId: over, tStartUs: start, durationUs: 2 * SEGMENT_US, color: rgba(OVER),
      });
      await invokeCmd(page, "update_layer_params", { layerId: id, patch: { kind: "Color", blend_mode: "Multiply" } });
      sides.push(id);
    }
    await invokeCmd(page, "add_transition", { fromLayerId: sides[0], toLayerId: sides[1], durationUs: SEGMENT_US, kind: "Crossfade" });
    const root = await summary(page);
    const incoming = root.tracks.flatMap((t) => t.layers).find((l) => l.id === sides[1])!;

    await waitForHook(page, "weftcutSeekUs");
    // The hook exists before the preview that answers it.
    await expect.poll(() => page.evaluate(() => {
      try { (window as any).__weftcutTest.weftcutSeekUs(0); return true; } catch { return false; }
    }), { timeout: 30_000 }).toBe(true);
    const cases = [
      ...MODES.map((mode, i) => ({ what: mode, want: expected(mode), us: (i + 0.5) * SEGMENT_US })),
      { what: "Multiply inside a Group", want: [...OVER], us: (MODES.length + 0.5) * SEGMENT_US },
      { what: "Multiply mid-crossfade", want: expected("Multiply"), us: incoming.t_start_us + SEGMENT_US / 2 },
    ];
    for (const { what, want, us } of cases) {
      const png = await page.evaluate(async (t) => {
        const hook = (window as any).__weftcutTest;
        hook.weftcutSeekUs(t);
        return (await hook.capturePreviewFramePng()) as string;
      }, us);
      expectColour(centre(["-f", "png_pipe", "-i", "pipe:0"], Buffer.from(png, "base64")), want, `preview ${what}`);
    }

    const file = path.join(tmpDir("weftcut-blend-out-"), "blend.mp4");
    const { done } = await driveExport(page, { outputAbsPath: file }, { hook: "exportTimeline", timeout: 120_000 });
    if (!done.ok) throw new Error("export failed: " + done.error);
    for (const { what, want, us } of cases)
      expectColour(centre(["-ss", String(us / 1e6), "-i", file]), want, `export ${what}`);
  } finally {
    await app.close();
  }
});
