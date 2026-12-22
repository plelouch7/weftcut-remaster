// The grading effects and the LUT, on real GPU pixels: every patch of a colour
// chart must match the CPU twin (gradeReference.ts) in preview and in the
// exported file, on WebGPU and on WebGL.
import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PNG } from 'pngjs'
import { parseCube } from '../../src/shared/effects/cube'
import { colorBalanceReference, lutReference, shadowsReference, vibranceReference, type Rgb } from '../../src/renderer/render/effects/filters/gradeReference'
import { launchApp, newProject, importAndPlaceMedia, invokeCmd, rootSummary, driveExport, tmpDir, waitForHook } from './helpers/driver'

const ffmpegPlatform = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform as 'darwin' | 'win32' | 'linux']
const ffmpeg = fileURLToPath(new URL(`../../resources/ffmpeg/${ffmpegPlatform}/ffmpeg${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url))

const PATCHES: Rgb[] = [[0, 0, 0], [255, 255, 255], [40, 40, 40], [128, 128, 128], [150, 110, 90], [30, 60, 110], [90, 140, 70], [200, 180, 60]]
const PATCH = 64
const CANVAS = { width: PATCHES.length * PATCH, height: 128, fpsNum: 30, fpsDen: 1 }

/** A curved, channel-crossing look over a cube too coarse to hide a wrong
 *  corner or a wrong axis order. */
const N = 5
const LOOK = `TITLE "Look"\nLUT_3D_SIZE ${N}\n${Array.from({ length: N ** 3 }, (_, i) => {
  const [r, g, b] = [i % N, Math.floor(i / N) % N, Math.floor(i / (N * N))].map((v) => v / (N - 1)) as Rgb
  return [0.1 + 0.8 * r ** 1.5, 0.7 * g + 0.3 * b * r, 0.9 * b ** 0.7].map((v) => v.toFixed(6)).join(' ')
}).join('\n')}\n`

interface Grade { kind: string; params: Record<string, number>; expected: (c: Rgb) => Rgb }
const GRADES: Grade[] = [
  { kind: 'shadows', params: { amount: 60 }, expected: (c) => shadowsReference(c, 60) },
  { kind: 'vibrance', params: { amount: 80 }, expected: (c) => vibranceReference(c, 80) },
  { kind: 'white_balance', params: { temperature: 50, tint: -40 }, expected: ([r, g, b]) => [Math.min(1, r * 1.15), Math.min(1, g * 1.08), b * 0.85] },
  {
    kind: 'color_balance', params: { shadowsB: 50, midtonesR: 40, midtonesG: -20, highlightsR: -30, highlightsB: 25 },
    expected: (c) => colorBalanceReference(c, { shadows: [0, 0, 50], midtones: [40, -20, 0], highlights: [-30, 0, 25] }),
  },
]

/** Preview: two 8-bit roundings plus float against double. */
const PREVIEW_LEVELS = 2
/** Export: the same, then an 8-bit YUV round trip. */
const EXPORT_LEVELS = 6

const levels = (c: Rgb): Rgb => c.map((v) => Math.round(v * 255)) as Rgb
const want = (f: (c: Rgb) => Rgb): Rgb[] => PATCHES.map((p) => levels(f(p.map((v) => v / 255) as Rgb)))
const off = (got: Rgb[], expected: Rgb[]) => Math.max(...got.flatMap((c, i) => c.map((v, k) => Math.abs(v - expected[i]![k]!))))

async function preview(page: Page): Promise<Rgb[]> {
  return page.evaluate(async ({ n, size }) => {
    const hook = (window as any).__weftcutTest
    hook.weftcutSeekUs(0)
    const out = []
    for (let i = 0; i < n; i++) {
      const s = await hook.weftcutSampleComposite(i * size + size / 2, 64)
      out.push([s.r, s.g, s.b])
    }
    return out
  }, { n: PATCHES.length, size: PATCH }) as Promise<Rgb[]>
}

function exported(video: string): Rgb[] {
  const rgb = execFileSync(ffmpeg, ['-v', 'error', '-i', video, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'])
  return PATCHES.map((_, i) => { const at = (64 * CANVAS.width + i * PATCH + PATCH / 2) * 3; return [rgb[at]!, rgb[at + 1]!, rgb[at + 2]!] })
}

async function expectPreview(page: Page, label: string, expected: Rgb[]): Promise<void> {
  let last: Rgb[] = []
  await expect.poll(async () => { last = await preview(page); return off(last, expected) }, { timeout: 20_000, message: `${label}: preview` })
    .toBeLessThanOrEqual(PREVIEW_LEVELS)
    .catch((e: Error) => { throw new Error(`${e.message}\n got ${JSON.stringify(last)}\nwant ${JSON.stringify(expected)}`) })
}

const render = (page: Page, video: string, settings: Record<string, unknown> = {}) => driveExport(page,
  { outputAbsPath: video, settings: { encoderEngine: 'native', hwAccel: 'software', includeAudio: false, audio: { include: false }, ...settings }, range: { startUs: 0, endUs: 500_000 } },
  { hook: 'exportTimeline', timeout: 90_000 })

const pickFile = (app: ElectronApplication, file: string) =>
  app.evaluate(({ dialog }, f) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [f] })) as typeof dialog.showOpenDialog }, file)

for (const backend of ['webgpu', 'webgl'] as const) {
  test(`color grading: preview and export match the reference on ${backend}`, async () => {
    test.setTimeout(240_000)
    const parent = tmpDir('weftcut-grading-')
    const png = new PNG({ width: CANVAS.width, height: CANVAS.height })
    for (let i = 0; i < CANVAS.width * CANVAS.height; i++) {
      const c = PATCHES[Math.floor((i % CANVAS.width) / PATCH)]!
      png.data.set([...c, 255], i * 4)
    }
    const chart = path.join(parent, 'chart.png')
    fs.writeFileSync(chart, PNG.sync.write(png))
    const look = path.join(parent, 'Soft look.cube')
    fs.writeFileSync(look, LOOK)

    const { app, page } = await launchApp({ locale: 'fr-FR' })
    let client: Client | undefined
    try {
      if (backend === 'webgl') {
        await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined }))
        await page.reload()
      }
      await newProject(page, { parentFolder: parent, name: 'Grading', canvas: CANVAS })
      const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath: chart })
      const effects = async () => (await rootSummary<any>(page)).tracks.flatMap((t: any) => t.layers).find((l: any) => l.id === layerId).effects
      const info = await page.evaluate(() => (window as any).api.mcp.getInfo())
      client = new Client({ name: 'grading', version: '1' }, { capabilities: {} })
      await client.connect(new StreamableHTTPClientTransport(new URL(info.url), { requestInit: { headers: { Authorization: `Bearer ${info.bearer_token}` } } }))
      const call = async (name: string, args: Record<string, unknown>) => {
        const r = await client!.callTool({ name, arguments: args }) as any
        const text = r.content[0].text as string
        if (r.isError) throw new Error(text)
        return JSON.parse(text)
      }
      await waitForHook(page, 'weftcutSampleComposite')
      await page.waitForFunction(() => { try { (window as any).__weftcutTest.weftcutSeekUs(0); return true } catch { return false } })
      await expectPreview(page, 'ungraded', PATCHES)

      for (const grade of GRADES) {
        const expected = want(grade.expected)
        const { effect_id } = await call('add_effect', { layer_id: layerId, kind: grade.kind, params: grade.params })
        await expectPreview(page, grade.kind, expected)
        const video = path.join(parent, `${grade.kind}.mp4`)
        const r = await render(page, video)
        expect(r.done.ok, r.done.error).toBe(true)
        expect(off(exported(video), expected), `${grade.kind}: export ${JSON.stringify(exported(video))} want ${JSON.stringify(expected)}`).toBeLessThanOrEqual(EXPORT_LEVELS)
        await call('delete_effect', { layer_id: layerId, effect_id })
      }

      // The LUT by hand: the card picks the file.
      await page.keyboard.press('Escape') // the finished export's dialog
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await waitForHook(page, 'revealLayer')
      await page.evaluate((id) => (window as any).__weftcutTest.revealLayer({ layerId: id }), layerId)
      await page.locator('.weft-dock-tab[data-panel-kind="effect"]').click()
      await page.getByTestId('effect-add').click()
      await page.getByTestId('effect-pick-lut').click()
      await expectPreview(page, 'lut without a file', PATCHES)
      await pickFile(app, chart)
      await page.getByTestId('lut-choose').click()
      await expect(page.locator('.settings-error')).toContainText('LUT 3D')
      await pickFile(app, look)
      await page.getByTestId('lut-choose').click()
      await expect(page.getByTestId('lut-file')).toHaveText('Soft look')
      const cube = parseCube(LOOK)
      const graded = want((c) => lutReference(c, cube))
      await expectPreview(page, 'lut', graded)
      await page.screenshot({ path: test.info().outputPath(`lut-${backend}.png`) })

      // The agent's half strength on the same effect.
      const [{ id: effectId, lut }] = await effects()
      expect(lut).toMatch(/^Soft look-[0-9a-f]{8}\.cube$/)
      expect(await call('apply_lut', { layer_id: layerId, effect_id: effectId, path: look, amount: 50 })).toMatchObject({ effect_id: effectId, lut, params: { amount: 50 } })
      const half = want((c) => lutReference(c, cube, 50))
      await expectPreview(page, 'lut at 50', half)

      // Saved, reopened, exported at 8 and 10 bits.
      const project = path.join(parent, 'Grading')
      await invokeCmd(page, 'project_save')
      await invokeCmd(page, 'project_open', { path: project })
      expect((await effects())[0]).toMatchObject({ kind: 'lut', lut })
      for (const [name, settings] of [['lut.mp4', {}], ['lut.mov', { codec: 'prores', proresProfile: '422' }]] as const) {
        const video = path.join(parent, name)
        const r = await render(page, video, settings)
        expect(r.done.ok, r.done.error).toBe(true)
        expect(off(exported(video), half), `${name}: ${JSON.stringify(exported(video))} want ${JSON.stringify(half)}`).toBeLessThanOrEqual(EXPORT_LEVELS)
      }

      // The file gone: the export stops and says which.
      fs.rmSync(path.join(project, 'LUTs', lut))
      const refused = await render(page, path.join(parent, 'gone.mp4'))
      expect(refused.done.ok).toBe(false)
      expect(fs.existsSync(path.join(parent, 'gone.mp4'))).toBe(false)
      expect(JSON.stringify(refused.done)).toContain(lut)
    } finally { await client?.close(); await app.close() }
  })
}
