import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { launchApp, newProject, importAndPlaceMedia, invokeCmd, rootSummary, driveExport, tmpDir, waitForHook } from './helpers/driver';

const require = createRequire(import.meta.url);
const { PNG } = require('pngjs');
const ffmpegPlatform = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform as 'darwin' | 'win32' | 'linux'];
const ffmpeg = fileURLToPath(new URL(`../../resources/ffmpeg/${ffmpegPlatform}/ffmpeg${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));

type Points = Record<string, readonly [number, number]>;

/** Each point as it looks over black. The readback is straight alpha: a soft edge
 *  shows in `a`, while `r` stays white down to the last covered pixel. */
async function sampleAll(page: Page, points: Points): Promise<Record<string, number>> {
  return page.evaluate(async (pts) => {
    const hook = (window as any).__weftcutTest;
    hook.weftcutSeekUs(0);
    const out: Record<string, number> = {};
    for (const [name, [x, y]] of Object.entries(pts)) {
      const px = await hook.weftcutSampleComposite(x, y);
      out[name] = px.r * px.a / 255;
    }
    return out;
  }, points);
}

/** `kept` reads as the white picture, `cut` as the black canvas behind it. */
async function expectMask(page: Page, kept: Points, cut: Points) {
  await expect.poll(async () => {
    const [k, c] = [await sampleAll(page, kept), await sampleAll(page, cut)];
    return [...Object.entries(k).filter(([, v]) => v < 250), ...Object.entries(c).filter(([, v]) => v > 5)];
  }, { timeout: 20_000 }).toEqual([]);
}

function exportedRed(video: string, [x, y]: readonly [number, number]) {
  return execFileSync(ffmpeg, ['-v', 'error', '-i', video, '-vf', `crop=2:2:${x}:${y}`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'])[0]!;
}

test('masks: shapes, soft edge, invert, a transformed layer, undo and export', async () => {
  test.setTimeout(120_000);
  const parent = tmpDir('weftcut-masks-');
  const png = new PNG({ width: 400, height: 200 });
  png.data.fill(255);
  const image = path.join(parent, 'white.png');
  fs.writeFileSync(image, PNG.sync.write(png));
  const { app, page } = await launchApp();
  try {
    await newProject(page, { parentFolder: parent, name: 'Masks test', canvas: { width: 400, height: 200, fpsNum: 30, fpsDen: 1 } });
    const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath: image });
    const effects = async () => (await rootSummary<any>(page)).tracks.flatMap((t: any) => t.layers).find((l: any) => l.id === layerId).effects;
    const patch = async (params: Record<string, number>) => {
      const effect = (await effects())[0].id;
      await invokeCmd(page, 'update_effect', { layerId, effectId: effect, patch: {
        params: Object.fromEntries(Object.entries(params).map(([k, value]) => [k, { mode: 'Static', value }])),
      } });
    };
    const swap = async (kind: string) => {
      for (const e of await effects()) await invokeCmd(page, 'remove_effect', { layerId, effectId: e.id });
      await invokeCmd(page, 'add_effect', { layerId, kind });
    };

    await waitForHook(page, 'revealLayer');
    await page.evaluate(id => (window as any).__weftcutTest.revealLayer({ layerId: id }), layerId);
    await page.locator('.weft-dock-tab[data-panel-kind="effect"]').click();
    await page.getByTestId('effect-add').click();
    await page.getByTestId('effect-pick-mask_circle').click();
    await expect.poll(async () => (await effects()).length).toBe(1);
    await waitForHook(page, 'weftcutSampleComposite');
    await page.waitForFunction(() => {
      try { (window as any).__weftcutTest.weftcutSeekUs(0); return true; } catch { return false; }
    });

    // Diameter 100 px of the 200 px side: round on a 2:1 layer.
    await patch({ size: 50 });
    const inCircle: Points = { centre: [200, 100], left: [155, 100], top: [200, 55] };
    const outCircle: Points = { left: [145, 100], top: [200, 45], diagonal: [238, 62] };
    await expectMask(page, inCircle, outCircle);
    await patch({ invert: 1 });
    await expectMask(page, outCircle, inCircle);
    await invokeCmd(page, 'project_undo');
    await expectMask(page, inCircle, outCircle);
    await patch({ size: 0 });
    await expectMask(page, {}, { centre: [200, 100] });

    // The mask is the layer's: at half scale and a quarter turn it moves with it.
    await patch({ size: 100, x: 0 });
    await invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'ImageOverlay', scale_x: 0.5, scale_y: 0.5, rotation_deg: 90 } });
    await expectMask(page, { layerLeftEnd: [200, 5], rim: [200, 44] }, { past: [200, 58], centre: [200, 100], farEnd: [200, 195] });
    await invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'ImageOverlay', scale_x: 1, scale_y: 1, rotation_deg: 0 } });

    await swap('mask_rectangle');
    await patch({ width: 50, height: 50 });
    await expectMask(page, { left: [105, 100], corner: [295, 145] }, { left: [95, 100], below: [200, 155] });
    // Full frame with a feather: only the layer's borders soften, inward.
    await patch({ width: 100, height: 100, feather: 40 });
    await expectMask(page, { centre: [200, 100], inside: [85, 100] }, { edge: [1, 100], corner: [2, 2] });
    const soft = await sampleAll(page, { outer: [20, 100], middle: [40, 100], inner: [60, 100] });
    expect(soft.outer!).toBeLessThan(soft.middle!);
    expect(soft.middle!).toBeLessThan(soft.inner!);

    await swap('mask_gradient');
    await patch({ feather: 100 });
    await expectMask(page, { right: [310, 100] }, { left: [90, 100] });
    const middle = (await sampleAll(page, { middle: [200, 100] })).middle!;
    expect(Math.abs(middle - 127.5)).toBeLessThanOrEqual(5);
    await patch({ angle: 90, feather: 20 });
    await expectMask(page, { bottom: [200, 130] }, { top: [200, 70] });

    await swap('mask_circle');
    await patch({ size: 50, feather: 10 });
    await expectMask(page, { centre: [200, 100] }, { outside: [145, 100] });
    const probes: Points = { centre: [200, 100], soft: [160, 100], outside: [130, 100] };
    const preview = await sampleAll(page, probes);
    for (const [name, settings] of [
      ['masks.mp4', { encoderEngine: 'native', hwAccel: 'software', audio: { include: false } }],
      ['masks-10bit.mov', { codec: 'prores', proresProfile: '422', encoderEngine: 'native', hwAccel: 'software', audio: { include: false } }],
    ] as const) {
      const video = path.join(parent, name);
      const exported = await driveExport(page, { outputAbsPath: video, settings: settings as any, range: { startUs: 0, endUs: 500_000 } }, { hook: 'exportTimeline', timeout: 90_000 });
      expect(exported.done.ok, exported.done.error).toBe(true);
      for (const flat of ['centre', 'outside'] as const) expect(Math.abs(exportedRed(video, probes[flat]!) - preview[flat]!), `${name} ${flat}`).toBeLessThanOrEqual(5);
      // On the slope the export's 2 px chroma block averages neighbours.
      expect(exportedRed(video, probes.soft!), `${name} soft`).toBeGreaterThan(preview.outside! + 20);
      expect(exportedRed(video, probes.soft!), `${name} soft`).toBeLessThan(preview.centre! - 20);
    }
  } finally { await app.close(); }
});
