import { expect, test, type Page } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { importAndPlaceMedia, launchApp, newProject, tmpDir } from './helpers/driver'

const RATE = 48_000
const SECONDS = 120
/// Near the end, where the lane is the widest the view ever scrolls.
const CLICK_SEC = 118

/// Two minutes of silence with a tone that starts on the dot at `CLICK_SEC`,
/// written here so the spec needs no fixture.
function lateToneWav(): string {
  const frames = RATE * SECONDS
  const wav = Buffer.alloc(44 + frames * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + frames * 2, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(RATE, 24)
  wav.writeUInt32LE(RATE * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(frames * 2, 40)
  for (let i = CLICK_SEC * RATE; i < frames; i++) {
    wav.writeInt16LE(Math.round(20_000 * Math.cos(((i - CLICK_SEC * RATE) / RATE) * 2000 * 2 * Math.PI)), 44 + i * 2)
  }
  const file = path.join(tmpDir('weftcut-deep-zoom-media-'), 'late-tone.wav')
  writeFileSync(file, wav)
  return file
}

/// The first column where the drawn wave leaves the midline, in client px.
const toneStartX = (page: Page) => page.getByTestId('timeline-waveform-tile').evaluateAll((tiles) => {
  for (const tile of tiles as HTMLCanvasElement[]) {
    if (tile.width === 0) continue
    const { width, height } = tile
    const rows = tile.getContext('2d')!.getImageData(0, 0, width, Math.floor(height * 0.35)).data
    for (let x = 0; x < width; x++) {
      for (let y = 0; y < Math.floor(height * 0.35); y++) {
        if (rows[(y * width + x) * 4 + 3]! > 60) {
          const box = tile.getBoundingClientRect()
          return box.left + (x / width) * box.width
        }
      }
    }
  }
  return null
})

test('the view zooms down to the samples, and they stay under the ruler', async () => {
  const { app, page } = await launchApp()
  try {
    await newProject(page, {
      parentFolder: tmpDir('weftcut-deep-zoom-'), name: 'deep-zoom',
      canvas: { width: 640, height: 360, fpsNum: 25, fpsDen: 1 },
    })
    await expect(page.locator('.splash-screen')).toHaveCount(0)
    await importAndPlaceMedia(page, { mediaAbsPath: lateToneWav() })
    // The A/B Roll display leaves out the fresh track the clip landed on.
    await page.locator('button[data-quick-action="toggleDisplayMode"]').click()
    await page.getByTestId('timeline-overview-zoomTimelineFit').click()

    const ruler = (await page.getByTestId('timeline-ruler').locator('..').locator('..').boundingBox())!
    const width = () => page.getByTestId('timeline-ruler').evaluate((el) => el.getBoundingClientRect().width)
    const tickX = () => page.getByTestId('timeline-ruler').getByText('00:01:58:00', { exact: true })
      .evaluate((el) => el.parentElement!.getBoundingClientRect().left)

    // The bare wheel over the ruler zooms about the pointer. Aim at the tone,
    // and aim again as it spreads apart.
    const lanes = page.getByTestId('timeline-track-viewport')
    const fitted = await width()
    let last = 0
    for (let i = 0; i < 60 && (await width()) !== last; i++) {
      last = await width()
      const target = await toneStartX(page)
      const x = Math.min(ruler.x + ruler.width - 20, Math.max(ruler.x + 20, target ?? ruler.x + ruler.width * 0.9))
      await page.mouse.move(x, ruler.y + ruler.height / 2)
      await page.mouse.wheel(0, -120)
      await page.waitForTimeout(180)
    }
    expect(await width()).toBeGreaterThan(fitted * 1000)
    await lanes.evaluate((el, [at, total]) => {
      const lane = document.querySelector<HTMLElement>('.timeline-layer')!.getBoundingClientRect().width
      el.scrollLeft = (at! / total!) * lane - 300
    }, [CLICK_SEC, SECONDS])

    // The tone's first sample, drawn from the audio itself, sits under the tick
    // of its own frame.
    await expect.poll(async () => {
      const [wave, tick] = [await toneStartX(page), await tickX().catch(() => null)]
      return wave === null || tick === null ? null : Math.abs(wave - tick)
    }).toBeLessThanOrEqual(3)
    // Its nodes can be in place with nothing painted (`MAX_LANE_DEVICE_PX`), so
    // the ruler is judged by its pixels too.
    const strip = await page.screenshot({ clip: { x: ruler.x, y: ruler.y, width: 600, height: ruler.height - 2 } })
    const shades = await page.evaluate(async (png) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob())
      const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!
      ctx.drawImage(bitmap, 0, 0)
      return new Set(new Uint32Array(ctx.getImageData(0, 0, bitmap.width, bitmap.height).data.buffer)).size
    }, strip.toString('base64'))
    expect(shades, 'ticks and labels are painted').toBeGreaterThan(8)
    // However wide the clip, only the strip around the view is mounted.
    expect(await page.getByTestId('timeline-waveform-tile').count()).toBeLessThan(8)
    await page.screenshot({ path: test.info().outputPath('deep.png') })

    await page.getByTestId('timeline-overview-zoomTimelineFit').click()
    await expect.poll(width).toBeLessThan(fitted * 1.01)
  } finally {
    await app.close()
  }
})
