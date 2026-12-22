import { expect, test, type Locator, type Page } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { importAndPlaceMedia, invokeCmd, launchApp, newProject, rootSummary, tmpDir } from './helpers/driver'

/// A 4 s mono tone, written here so the spec needs no fixture.
function toneWav(): string {
  const rate = 48_000
  const frames = rate * 4
  const wav = Buffer.alloc(44 + frames * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + frames * 2, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(frames * 2, 40)
  for (let i = 0; i < frames; i++) wav.writeInt16LE(Math.round(12_000 * Math.sin((i / rate) * 440 * 2 * Math.PI)), 44 + i * 2)
  const file = path.join(tmpDir('weftcut-envelope-media-'), 'tone.wav')
  writeFileSync(file, wav)
  return file
}

type Gain = { mode: 'Static'; value: number } | { mode: 'Keyframed'; value: { id: string; t_us: number; value: number }[] }
type AudioClip = { gain_db: Gain; fade_in_us: number; fade_out_us: number }

const clip = async (page: Page, id: string): Promise<AudioClip> => {
  const { tracks } = await rootSummary<{ tracks: { layers: { id: string; params: AudioClip }[] }[] }>(page)
  return tracks.flatMap(t => t.layers).find(l => l.id === id)!.params
}

async function dragBy(page: Page, target: Locator, dx: number, dy: number): Promise<void> {
  const box = (await target.boundingBox())!
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + dx, y + dy, { steps: 5 })
  await page.mouse.up()
}

test('fades, volume and view are edited on the timeline itself', async () => {
  const { app, page } = await launchApp()
  try {
    await newProject(page, {
      parentFolder: tmpDir('weftcut-envelope-'), name: 'envelope',
      canvas: { width: 640, height: 360, fpsNum: 25, fpsDen: 1 },
    })
    await expect(page.locator('.splash-screen')).toHaveCount(0)
    const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath: toneWav() })
    // The A/B Roll display leaves out the fresh track the clip landed on.
    await page.locator('button[data-quick-action="toggleDisplayMode"]').click()
    const block = page.locator(`.timeline-layer[data-layer-id="${layerId}"]`)
    const handle = (edge: 'in' | 'out') => block.getByTestId(`clip-fade-handle-${edge}`)

    // Selecting the clip is what brings the handles.
    await expect(handle('in')).toHaveCount(0)
    await block.click({ position: { x: 60, y: 8 } })
    await dragBy(page, handle('in'), 60, 0)
    await dragBy(page, handle('out'), -40, 0)
    await expect.poll(async () => (await clip(page, layerId)).fade_in_us).toBeGreaterThan(0)
    await expect.poll(async () => (await clip(page, layerId)).fade_out_us).toBeGreaterThan(0)

    await dragBy(page, block.getByTestId('clip-gain-line'), 0, 8)
    await expect.poll(async () => (await clip(page, layerId)).gain_db.value).toBeLessThan(0)

    // Mod+click adds a key; dragging it moves it in time and gain; Delete takes it.
    const line = (await block.getByTestId('clip-gain-line').boundingBox())!
    await page.keyboard.down('ControlOrMeta')
    await page.mouse.click(line.x + 100, line.y + line.height / 2)
    await page.keyboard.up('ControlOrMeta')
    const key = block.getByTestId('clip-gain-key')
    await expect(key).toHaveCount(1)
    const keys = async () => {
      const { gain_db } = await clip(page, layerId)
      return gain_db.mode === 'Keyframed' ? gain_db.value : []
    }
    const [before] = await keys()
    await dragBy(page, key, 40, -10)
    await expect.poll(async () => (await keys())[0]!.t_us).toBeGreaterThan(before!.t_us)
    expect((await keys())[0]!.value).toBeGreaterThan(before!.value)
    await page.screenshot({ path: test.info().outputPath('envelope.png') })
    await page.keyboard.press('Delete')
    await expect.poll(async () => (await clip(page, layerId)).gain_db.mode).toBe('Static')
    await expect(block).toHaveCount(1)

    // The overview: an end zooms, the window scrolls, a double-click fits.
    await invokeCmd(page, 'add_color_layer', { tStartUs: 0, durationUs: 60_000_000 })
    const strip = page.getByTestId('timeline-overview-strip')
    const view = page.getByTestId('timeline-overview-window')
    const lanes = page.getByTestId('timeline-track-viewport')
    const scrollLeft = () => lanes.evaluate(el => el.scrollLeft)
    const share = async () => (await view.boundingBox())!.width / (await strip.boundingBox())!.width
    await strip.dblclick()
    await expect.poll(share).toBeGreaterThan(0.95)
    await dragBy(page, page.getByTestId('timeline-overview-end'), -(await strip.boundingBox())!.width / 2, 0)
    await expect.poll(share).toBeLessThan(0.6)
    await expect.poll(scrollLeft).toBe(0)
    await dragBy(page, view, 100, 0)
    await expect.poll(scrollLeft).toBeGreaterThan(0)
    await page.screenshot({ path: test.info().outputPath('overview.png') })
    await strip.dblclick()
    await expect.poll(share).toBeGreaterThan(0.95)
  } finally {
    await app.close()
  }
})
