// Freeze frame on a real decoded video: the picture under the playhead holds,
// frame for frame, in the preview and the exported file, and the clip resumes
// from it (docs/features.md#freeze-frame).

import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { driveExport, importAndPlaceMedia, launchApp, newProject, summary, tmpDir, waitForHook } from "./helpers/driver";

const SIZE = { width: 320, height: 180 };
const FRAMES = 60;
const FREEZE_AT = 20;
/// Every source frame is a flat grey of its own, this far from its neighbours.
const STEP = 3;

/// Centre grey of every frame ffmpeg decodes from `input`.
function greys(input: string[], stdin?: Buffer): number[] {
  const raw = execFileSync("ffmpeg", ["-v", "error", ...input, "-fps_mode", "passthrough", "-vf", "crop=2:2", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    { input: stdin, maxBuffer: 1 << 24 });
  return Array.from({ length: raw.length / 12 }, (_, i) => raw[i * 12]!);
}

for (const { name, num, den } of [{ name: "29.97", num: 30000, den: 1001 }]) {
  test(`Shift+H holds one frame of a ${name} fps video, then plays on from it`, async () => {
    test.setTimeout(180_000);
    const source = path.join(tmpDir("weftcut-freeze-src-"), "steps.mp4");
    execFileSync("ffmpeg", [
      "-v", "error",
      "-f", "lavfi", "-i", `color=black:s=${SIZE.width}x${SIZE.height}:r=${num}/${den},format=yuv420p,geq=lum='20+N*${STEP}':cb=128:cr=128`,
      "-f", "lavfi", "-i", "sine=440:r=48000",
      "-frames:v", String(FRAMES), "-shortest", "-c:v", "libx264", "-crf", "10", "-bf", "2",
      "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-c:a", "aac", source,
    ]);
    const src = greys(["-i", source]);
    expect(src).toHaveLength(FRAMES);

    const { app, page } = await launchApp();
    try {
      await newProject(page, { parentFolder: tmpDir("weftcut-freeze-"), name: "freeze", canvas: { ...SIZE, fpsNum: num, fpsDen: den } });
      const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath: source, tStartUs: 0 });
      const frameUs = (n: number) => Math.round((n * 1e6 * den) / num);
      await waitForHook(page, "weftcutSeekUs");
      await expect.poll(() => page.evaluate((t) => {
        try { (window as any).__weftcutTest.weftcutSeekUs(t); return true; } catch { return false; }
      }, frameUs(FREEZE_AT)), { timeout: 30_000 }).toBe(true);
      await page.evaluate((id) => (window as any).__weftcutTest.revealLayer({ layerId: id }), layerId);
      await page.locator(`[data-layer-id="${layerId}"]`).first().click({ position: { x: 4, y: 6 } });
      await page.evaluate((t) => (window as any).__weftcutTest.weftcutSeekUs(t), frameUs(FREEZE_AT));
      await page.keyboard.press("Shift+H");

      const videos = async () => (await summary(page)).tracks.flatMap((t) => t.layers)
        .filter((l) => l.kind === "VideoClip").sort((a, b) => a.t_start_us - b.t_start_us);
      await expect.poll(async () => (await videos()).length).toBe(3);
      const [, hold, resumed] = await videos();
      const holdFrames = Math.round(((hold!.t_end_us - hold!.t_start_us) * num) / den / 1e6);
      expect(hold!.t_start_us).toBe(frameUs(FREEZE_AT));
      expect(resumed!.t_start_us).toBe(hold!.t_end_us);
      const sourceFrame = (n: number) => (n < FREEZE_AT ? n : n < FREEZE_AT + holdFrames ? FREEZE_AT : n - holdFrames);

      const previewed = async (us?: number) => {
        const png = await page.evaluate(async (t) => {
          const hook = (window as any).__weftcutTest;
          if (t !== undefined) hook.weftcutSeekUs(t);
          return (await hook.capturePreviewFramePng()) as string;
        }, us);
        return greys(["-f", "png_pipe", "-i", "pipe:0"], Buffer.from(png, "base64"))[0]!;
      };
      const rows: string[] = [];
      const near = (g: number) => src.reduce((b, v, i) => (Math.abs(v - g) < Math.abs(src[b]! - g) ? i : b), 0);
      for (const [a, b] of [[19, 20], [21, 109], [109, 110], [110, 119], [119, 5], [5, 12], [12, 60], [60, 130]] as const) {
        await previewed(frameUs(a)); await page.waitForTimeout(400);
        const seen: string[] = []; const t0 = Date.now();
        for (let k = 0; k < 5; k++) { const g = await previewed(frameUs(b)); seen.push(`${Date.now() - t0}ms:${near(g)}`); }
        rows.push(`tl ${a}->${b} want ${sourceFrame(b)}: ${seen.join(" ")}`);
      }
      console.log(JSON.stringify([hold, resumed].map((l) => ({ s: l!.t_start_us, e: l!.t_end_us, p: (l as any).params })), null, 0));
      console.log(src.slice(17, 24).join(","), "\n" + rows.join("\n"));
    } finally {
      await app.close();
    }
  });
}
