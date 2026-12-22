// Background removal end to end: a drawn person is found, the rest disappears,
// in preview and in the exported file, on WebGPU and on WebGL.
import { test, expect, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PNG } from 'pngjs'
import { launchApp, newProject, importAndPlaceMedia, rootSummary, driveExport, tmpDir, waitForHook } from './helpers/driver'

const ffmpegPlatform = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform as 'darwin' | 'win32' | 'linux']
const ffmpeg = fileURLToPath(new URL(`../../resources/ffmpeg/${ffmpegPlatform}/ffmpeg${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url))

const W = 1280, H = 720
type Rgb = [number, number, number]
const SHIRT: Rgb = [36, 71, 107]
/** Where the person stands in the first second, then in the second one. */
const STANDS = [400, 880]

function picture(cx: number): Buffer {
  const png = new PNG({ width: W, height: H })
  const inside = (x: number, y: number, ex: number, ey: number, rx: number, ry: number) => ((x - ex) / rx) ** 2 + ((y - ey) / ry) ** 2 < 1
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let c: Rgb = [122 + (x / W) * 60, 138 + (x / W) * 40, 153]
    if (inside(x, y, cx, 250, 128, 160)) c = [43, 27, 18]
    if (inside(x, y, cx, 760, 310, 330)) c = SHIRT
    if (Math.abs(x - cx) < 45 && y > 360 && y < 455) c = [217, 165, 130]
    if (inside(x, y, cx, 275, 95, 125)) c = [224, 176, 140]
    for (const eye of [-38, 38]) {
      if (inside(x, y, cx + eye, 255, 16, 9)) c = [255, 255, 255]
      if (inside(x, y, cx + eye, 255, 8, 8)) c = [51, 34, 17]
    }
    if (inside(x, y, cx, 340, 34, 10)) c = [165, 73, 63]
    png.data.set([...c.map(Math.round), 255], (y * W + x) * 4)
  }
  return PNG.sync.write(png)
}

/** The shirt of the person standing at `stand`, and the wall where they are not. */
const points = (stand: number) => ({ body: [STANDS[stand]!, 620] as const, wall: [STANDS[1 - stand]!, 250] as const })
const isShirt = (c: Rgb) => c.every((v, i) => Math.abs(v - SHIRT[i]!) <= 12)
const isEmpty = (c: Rgb) => c.every((v) => v <= 8)

const sample = (page: Page, tUs: number, at: readonly [number, number]) => page.evaluate(async ({ tUs, x, y }) => {
  const hook = (window as any).__weftcutTest
  hook.weftcutSeekUs(tUs)
  const s = await hook.weftcutSampleComposite(x, y)
  return [s.r, s.g, s.b]
}, { tUs, x: at[0], y: at[1] }) as Promise<Rgb>

function exported(video: string, tS: number, [x, y]: readonly [number, number]): Rgb {
  const rgb = execFileSync(ffmpeg, ['-v', 'error', '-ss', String(tS), '-i', video, '-frames:v', '1', '-vf', `crop=2:2:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'])
  return [rgb[0]!, rgb[1]!, rgb[2]!]
}

for (const backend of ['webgpu', 'webgl'] as const) {
  test(`background removal keeps the person in preview and export on ${backend}`, async () => {
    test.setTimeout(180_000)
    const parent = tmpDir('weftcut-matte-')
    STANDS.forEach((cx, i) => fs.writeFileSync(path.join(parent, `p${i}.png`), picture(cx)))
    const clip = path.join(parent, 'person.mp4')
    execFileSync(ffmpeg, ['-v', 'error', '-loop', '1', '-t', '1', '-framerate', '30', '-i', path.join(parent, 'p0.png'),
      '-loop', '1', '-t', '1', '-framerate', '30', '-i', path.join(parent, 'p1.png'),
      '-filter_complex', '[0][1]concat=n=2,scale=out_color_matrix=bt709,format=yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-c:v', 'libx264', '-crf', '12', '-g', '30', clip])

    const { app, page } = await launchApp({ locale: 'en-US' })
    try {
      const outside = await app.evaluateHandle(({ session }) => {
        const urls: string[] = []
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (d, done) => { urls.push(d.url); done({}) })
        return urls
      })
      if (backend === 'webgl') {
        await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined }))
        await page.reload()
      }
      await newProject(page, { parentFolder: parent, name: 'Matte', canvas: { width: W, height: H, fpsNum: 30, fpsDen: 1 } })
      const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath: clip })
      await waitForHook(page, 'weftcutSampleComposite')
      await page.waitForFunction(() => { try { (window as any).__weftcutTest.weftcutSeekUs(0); return true } catch { return false } })
      await expect.poll(async () => isShirt(await sample(page, 500_000, points(0).body)), { timeout: 20_000 }).toBe(true)
      expect(isEmpty(await sample(page, 500_000, points(0).wall))).toBe(false)

      await waitForHook(page, 'revealLayer')
      await page.evaluate((id) => (window as any).__weftcutTest.revealLayer({ layerId: id }), layerId)
      await page.locator('.weft-dock-tab[data-panel-kind="effect"]').click()
      await page.getByTestId('effect-add').click()
      await page.getByTestId('effect-pick-remove_background').click()
      const run = page.getByTestId('matte-run')
      await run.click()
      await expect(run).toHaveText('Run the analysis again', { timeout: 90_000 })
      await expect(page.getByTestId('matte-problem')).toHaveCount(0)
      const effect = (await rootSummary<any>(page)).tracks.flatMap((t: any) => t.layers).find((l: any) => l.id === layerId).effects[0]
      expect(fs.readdirSync(path.join(parent, 'Matte', 'Mattes'))).toEqual([effect.matte])

      const video = path.join(parent, 'out.mp4')
      const r = await driveExport(page, { outputAbsPath: video, settings: { encoderEngine: 'native', hwAccel: 'software', includeAudio: false, audio: { include: false } } }, { hook: 'exportTimeline', timeout: 90_000 })
      expect(r.done.ok, r.done.error).toBe(true)
      // Each side of the cut has its own picture: a matte one frame off shows here.
      for (const [frame, stand] of [[15, 0], [29, 0], [30, 1], [45, 1]] as const) {
        const { body, wall } = points(stand), tUs = Math.round((frame * 1e6) / 30)
        await expect.poll(async () => isShirt(await sample(page, tUs, body)) && isEmpty(await sample(page, tUs, wall)), { timeout: 20_000, message: `preview, frame ${frame}` }).toBe(true)
        const [b, w] = [exported(video, frame / 30, body), exported(video, frame / 30, wall)]
        expect(isShirt(b), `export, frame ${frame}, body ${b}`).toBe(true)
        expect(isEmpty(w), `export, frame ${frame}, wall ${w}`).toBe(true)
      }
      expect((await outside.jsonValue()).filter((u) => !/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(u))).toEqual([])

      // The file gone: an export stops instead of showing the background.
      fs.rmSync(path.join(parent, 'Matte', 'Mattes'), { recursive: true })
      const again = await driveExport(page, { outputAbsPath: path.join(parent, 'again.mp4'), settings: { encoderEngine: 'native', hwAccel: 'software', includeAudio: false, audio: { include: false } } }, { hook: 'exportTimeline', timeout: 90_000 })
      expect(again.done.ok).toBe(false)
      expect(JSON.stringify(again.done)).toMatch(/MatteUnavailable|Background removal data/)
    } finally {
      await app.close()
    }
  })
}
