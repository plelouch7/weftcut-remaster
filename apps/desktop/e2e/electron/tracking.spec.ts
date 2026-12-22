// Picking a subject in the preview and following it (ADR 0205), and steadying a
// clip (ADR 0204), from the inspector to what the preview shows.
import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { importAndPlaceMedia, invokeCmd, launchApp, newProject, rootSummary, summary, tmpDir, waitForHook } from "./helpers/driver";

const FPS = 30, FRAMES = 60;
/// Centre of the tile in the source at frame `n`. `overlay` counts from 1.
const tileX = (n: number) => 96 + 7 * n;
const seconds = (n: number) => Math.round((n * 1e6) / FPS);

function movingTile(dir: string): string {
  const file = path.join(dir, "tile.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-y",
    "-f", "lavfi", "-i", `color=0x404040:s=640x360:r=${FPS},noise=alls=20:allf=t`,
    "-f", "lavfi", "-i", `color=red:s=64x64:r=${FPS},drawbox=x=8:y=8:w=24:h=24:color=white:t=fill,drawbox=x=36:y=30:w=20:h=26:color=black:t=fill`,
    "-filter_complex", "[0:v][1:v]overlay=x='64+7*(n-1)':y=148:eval=frame", "-frames:v", String(FRAMES),
    "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "14", file]);
  return file;
}

const layerOf = async (page: Page, id: string): Promise<any> => {
  const layer = (await rootSummary<any>(page)).tracks.flatMap((t: any) => t.layers).find((l: any) => l.id === id);
  if (!layer) throw new Error(`no layer ${id}`);
  return layer;
};
/// A linear track's value at a frame.
function valueAt(track: any, frame: number): number {
  if (track.mode === "Static") return track.value;
  const t = seconds(frame), keys = track.value as { t_us: number; value: number }[];
  const b = keys.findIndex((k) => k.t_us >= t);
  if (b < 0) return keys.at(-1)!.value;
  if (b === 0) return keys[0]!.value;
  const [p, q] = [keys[b - 1]!, keys[b]!];
  return p.value + ((q.value - p.value) * (t - p.t_us)) / (q.t_us - p.t_us);
}

async function reveal(page: Page, layerId: string, panel: "effect" | "attribute") {
  await waitForHook(page, "revealLayer");
  await page.evaluate((id) => (window as any).__weftcutTest.revealLayer({ layerId: id }), layerId);
  await page.locator(`.weft-dock-tab[data-panel-kind="${panel}"]`).click();
}
async function seek(page: Page, frame: number) {
  await waitForHook(page, "weftcutSeekUs");
  await expect.poll(() => page.evaluate((t) => {
    try { (window as any).__weftcutTest.weftcutSeekUs(t); return true; } catch { return false; }
  }, seconds(frame)), { timeout: 30_000 }).toBe(true);
}
/// Whether the tile, the only red in the picture, is under a composition point.
const redAt = (page: Page, frame: number, x: number, y: number) => page.evaluate(async ([t, px, py]) => {
  const hook = (window as any).__weftcutTest;
  hook.weftcutSeekUs(t);
  const p = await hook.weftcutSampleComposite(px, py);
  return p.r > 150 && p.g < 100;
}, [seconds(frame), x, y] as const);
async function pick(page: Page, testId: string, canvas: { width: number; height: number }, x: number, y: number) {
  await page.getByTestId(testId).click();
  await expect(page.getByTestId("colorpick-overlay")).toBeVisible();
  const box = (await page.locator("canvas").first().boundingBox())!;
  const scale = Math.min(box.width / canvas.width, box.height / canvas.height);
  await page.mouse.click(box.x + (box.width - canvas.width * scale) / 2 + x * scale, box.y + (box.height - canvas.height * scale) / 2 + y * scale);
}

test("a mask and a title follow what was clicked in the video under them", async () => {
  test.setTimeout(120_000);
  const dir = tmpDir("weftcut-follow-"), canvas = { width: 640, height: 360, fpsNum: FPS, fpsDen: 1 };
  const { app, page } = await launchApp();
  try {
    await newProject(page, { parentFolder: dir, name: "follow", canvas });
    await importAndPlaceMedia(page, { mediaAbsPath: movingTile(dir) });
    const track = await invokeCmd<string>(page, "add_track", {});
    const blur = await invokeCmd<string>(page, "add_color_layer", { trackId: track, tStartUs: 0, durationUs: seconds(FRAMES), color: { r: 0, g: 0, b: 0, a: 0 }, adjustment: true });
    await invokeCmd(page, "add_effect", { layerId: blur, kind: "mask_circle" });
    const middle = 30;
    await seek(page, middle);
    await expect.poll(() => redAt(page, middle, tileX(middle), 154), { timeout: 20_000 }).toBe(true);
    await reveal(page, blur, "effect");
    await pick(page, "track-mask", canvas, tileX(middle), 180);
    await expect.poll(async () => (await layerOf(page, blur)).effects[0].params.x?.mode, { timeout: 30_000 }).toBe("Keyframed");
    const { x, y } = (await layerOf(page, blur)).effects[0].params;
    for (const n of [0, 15, 30, 45, 59]) {
      expect(Math.abs(valueAt(x, n) * 6.4 - tileX(n)), `mask x at ${n}`).toBeLessThan(5);
      expect(Math.abs(valueAt(y, n) * 3.6 - 180), `mask y at ${n}`).toBeLessThan(5);
    }
    // One undo entry.
    await invokeCmd(page, "project_undo");
    expect((await layerOf(page, blur)).effects[0].params.x?.mode).not.toBe("Keyframed");

    const title = await invokeCmd<string>(page, "add_text_layer", { trackId: await invokeCmd<string>(page, "add_track", {}), tStartUs: 0, durationUs: seconds(FRAMES), content: "Hi" });
    await invokeCmd(page, "update_layer_params", { layerId: title, patch: { kind: "Text", x: 200, y: 60 } });
    await reveal(page, title, "attribute");
    await seek(page, middle);
    await pick(page, "track-follow", canvas, tileX(middle), 180);
    await expect.poll(async () => (await layerOf(page, title)).params.x.mode, { timeout: 30_000 }).toBe("Keyframed");
    const moved = (await layerOf(page, title)).params;
    for (const n of [0, 30, 59]) {
      expect(Math.abs(valueAt(moved.x, n) - 200 - (tileX(n) - tileX(middle))), `title x at ${n}`).toBeLessThan(4);
      expect(Math.abs(valueAt(moved.y, n) - 60), `title y at ${n}`).toBeLessThan(4);
    }
  } finally {
    await app.close();
  }
});

test("a wide clip reframed to a vertical frame keeps the subject in view, and can be steadied", async () => {
  test.setTimeout(120_000);
  const dir = tmpDir("weftcut-reframe-"), canvas = { width: 202, height: 360, fpsNum: FPS, fpsDen: 1 };
  const { app, page } = await launchApp();
  try {
    await newProject(page, { parentFolder: dir, name: "reframe", canvas });
    const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath: movingTile(dir) });
    await invokeCmd(page, "update_layer_params", { layerId, patch: { kind: "VideoClip", x: 101, y: 180, scale_x: 1, scale_y: 1 } });
    // The clip is centred, so the source's middle is the frame's.
    const middle = 32, onFrame = 101 + tileX(middle) - 320;
    await seek(page, middle);
    await expect.poll(() => redAt(page, middle, onFrame, 154), { timeout: 20_000 }).toBe(true);
    await reveal(page, layerId, "attribute");
    await pick(page, "track-reframe", canvas, onFrame, 180);
    await expect.poll(async () => (await layerOf(page, layerId)).params.x.mode, { timeout: 30_000 }).toBe("Keyframed");
    const place = (await layerOf(page, layerId)).params;
    for (const n of [2, 20, 40, 57]) {
      const at = Math.round(valueAt(place.x, n) + (tileX(n) - 320));
      expect(at, `subject at ${n}`).toBeGreaterThan(0);
      expect(at, `subject at ${n}`).toBeLessThan(202);
      await expect.poll(() => redAt(page, n, at, 152), { timeout: 20_000 }).toBe(true);
    }

    await page.getByRole("combobox", { name: "Stabilization" }).click();
    await page.getByRole("option", { name: "Medium" }).click();
    const mediaOf = async () => (await summary(page) as any).media.find((m: any) => m.id === mediaId);
    let mediaId = "";
    await expect.poll(async () => { mediaId = (await layerOf(page, layerId)).params.media_id; return (await mediaOf())?.stabilized; }, { timeout: 60_000 }).toBe(30);
    expect((await mediaOf()).path.replace(/\\/g, "/")).toContain("/Media/Stabilized/");
    await expect(page.getByRole("combobox", { name: "Stabilization" })).toContainText("Medium");
    // Its picture is on screen.
    await expect.poll(() => page.evaluate(async (t) => {
      const hook = (window as any).__weftcutTest;
      hook.weftcutSeekUs(t);
      return (await hook.weftcutSampleComposite(20, 20)).r > 30;
    }, seconds(20)), { timeout: 30_000 }).toBe(true);
    await invokeCmd(page, "project_undo");
    await expect(page.getByRole("combobox", { name: "Stabilization" })).toContainText("Off");
  } finally {
    await app.close();
  }
});
