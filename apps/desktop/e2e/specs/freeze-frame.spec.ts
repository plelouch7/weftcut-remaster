// Freeze frame on a real decoded video: the picture under the playhead holds,
// frame for frame, in the preview and the exported file, and the clip resumes
// from it (docs/features.md#freeze-frame).

import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { driveExport, importAndPlaceMedia, launchApp, newProject, summary, tmpDir, waitForHook } from "./helpers/driver";

const SIZE = { width: 320, height: 180 };
const FRAMES = 36;
const FREEZE_AT = 14;
/// Every source frame is a flat grey of its own, this far from its neighbours:
/// further than lossy encoding shifts a flat field.
const STEP = 6;

/// Centre grey of every frame ffmpeg decodes from `input`.
function greys(input: string[], stdin?: Buffer): number[] {
  const raw = execFileSync("ffmpeg", ["-v", "error", ...input, "-fps_mode", "passthrough", "-vf", "crop=2:2", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    { input: stdin, maxBuffer: 1 << 24 });
  return Array.from({ length: raw.length / 12 }, (_, i) => raw[i * 12]!);
}

for (const { name, num, den } of [{ name: "30", num: 30, den: 1 }, { name: "29.97", num: 30000, den: 1001 }]) {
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

      const nearest = (g: number) => src.reduce((best, v, i) => (Math.abs(v - g) < Math.abs(src[best]! - g) ? i : best), 0);
      const shown = async () => {
        const png = await page.evaluate(() => (window as any).__weftcutTest.capturePreviewFramePng() as Promise<string>);
        return nearest(greys(["-f", "png_pipe", "-i", "pipe:0"], Buffer.from(png, "base64"))[0]!);
      };
      const seek = (n: number) => page.evaluate((t) => (window as any).__weftcutTest.weftcutSeekUs(t), frameUs(n));
      const resume = FREEZE_AT + holdFrames;
      for (const n of [FREEZE_AT - 1, FREEZE_AT, FREEZE_AT + 1, resume - 1, resume, resume + 9]) {
        await seek(n);
        await expect.poll(shown, { message: `preview frame ${n}`, timeout: 20_000 }).toBe(sourceFrame(n));
      }
      // Playback leaves the hold and runs on.
      await seek(resume - 10);
      await expect.poll(shown, { timeout: 20_000 }).toBe(FREEZE_AT);
      await page.keyboard.press("Space");
      await expect.poll(shown, { message: "playing past the hold", timeout: 20_000 }).toBeGreaterThan(FREEZE_AT + 5);

      const file = path.join(tmpDir("weftcut-freeze-out-"), "freeze.mp4");
      const { done } = await driveExport(page, { outputAbsPath: file }, { hook: "exportTimeline", timeout: 120_000 });
      if (!done.ok) throw new Error("export failed: " + done.error);
      const out = greys(["-i", file]);
      expect(out).toHaveLength(FRAMES + holdFrames);
      expect(out.map(nearest)).toEqual(out.map((_, n) => sourceFrame(n)));

      // The linked sound stops for the hold and comes back with the picture.
      const level = (from: number, seconds: number) => {
        const pcm = execFileSync("ffmpeg", ["-v", "error", "-ss", String(from), "-t", String(seconds), "-i", file, "-f", "f32le", "-ac", "1", "-"], { maxBuffer: 1 << 24 });
        const s = new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length));
        return Math.sqrt(s.reduce((a, v) => a + v * v, 0) / s.length);
      };
      const loud = level(0.05, 0.3);
      expect(loud).toBeGreaterThan(0.01);
      expect(level(hold!.t_start_us / 1e6 + 0.5, 2)).toBeLessThan(loud / 100);
      expect(level(hold!.t_end_us / 1e6 + 0.1, 0.4)).toBeGreaterThan(loud / 2);
    } finally {
      await app.close();
    }
  });
}
