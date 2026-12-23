// Duck music, the EQ / compressor / normalize effects and Mark beats, from the
// command or tool a user reaches for down to the exported sound
// (docs/features.md, docs/audio.md § Clip effects).
import { test, expect, type Page } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchApp, newProject, importAndPlaceMedia, rootSummary, driveExport, tmpDir } from './helpers/driver'

const platform = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform as 'darwin' | 'win32' | 'linux']
const ffmpeg = fileURLToPath(new URL(`../../resources/ffmpeg/${platform}/ffmpeg${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url))
const RATE = 48_000

/** A 16-bit mono WAV of `f(t)`. */
function wav(file: string, seconds: number, f: (t: number) => number): string {
  const n = seconds * RATE
  const b = Buffer.alloc(44 + n * 2)
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 2, 28)
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, f(i / RATE))) * 32767), 44 + i * 2)
  fs.writeFileSync(file, b)
  return file
}
const sine = (hz: number, amp: number) => (t: number) => amp * Math.sin(2 * Math.PI * hz * t)

/** Level of the `hz` partial over [from, to) seconds, dB: other sounds in the
 *  mix do not count. */
function partialDb(pcm: Float32Array, hz: number, from: number, to: number): number {
  let re = 0, im = 0
  const a = Math.round(from * RATE), b = Math.round(to * RATE)
  for (let i = a; i < b; i++) { const w = 2 * Math.PI * hz * i / RATE; re += pcm[i]! * Math.cos(w); im += pcm[i]! * Math.sin(w) }
  return 20 * Math.log10(2 * Math.hypot(re, im) / (b - a) + 1e-9)
}
function loudness(file: string): number {
  const log = spawnSync(ffmpeg, ['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128=framelog=quiet', '-f', 'null', '-'], { encoding: 'utf8' }).stderr
  return Number(/I:\s+(-?[\d.]+) LUFS/.exec(log)?.[1])
}

let app: Awaited<ReturnType<typeof launchApp>>['app'], page: Page, client: Client, dir: string
test.beforeEach(async () => {
  dir = tmpDir('weftcut-audio-tools-');
  ({ app, page } = await launchApp({ locale: 'en-US' }))
  await newProject(page, { parentFolder: dir, name: 'Audio', canvas: { width: 320, height: 180, fpsNum: 30, fpsDen: 1 } })
  const info = await page.evaluate(() => (window as any).api.mcp.getInfo())
  client = new Client({ name: 'audio-tools', version: '1' }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(info.url), { requestInit: { headers: { Authorization: `Bearer ${info.bearer_token}` } } }))
})
test.afterEach(async () => { await client?.close(); await app?.close() })

async function call(name: string, args: Record<string, unknown>): Promise<any> {
  const r = await client.callTool({ name, arguments: args }) as any
  if (r.isError) throw new Error(r.content[0].text)
  return JSON.parse(r.content[0].text)
}
const layerOf = async (id: string) => (await rootSummary<any>(page)).tracks.flatMap((t: any) => t.layers).find((l: any) => l.id === id)

async function exportPcm(name: string): Promise<{ pcm: Float32Array; file: string }> {
  const file = path.join(dir, name)
  const r = await driveExport(page, { outputAbsPath: file, settings: { includeVideo: false, includeAudio: true } }, { hook: 'exportTimeline', timeout: 120_000 })
  expect(r.done.ok, r.done.error).toBe(true)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const raw = execFileSync(ffmpeg, ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(RATE), '-f', 'f32le', 'pipe:1'], { maxBuffer: 1 << 28 })
  return { pcm: new Float32Array(new Uint8Array(raw).buffer), file }
}

/** Run a command the way a user does: the search palette, by its name. */
async function run(command: string): Promise<void> {
  await page.keyboard.press('ControlOrMeta+k')
  const input = page.locator('.search-palette-input input')
  await input.fill(command)
  await expect(page.locator('.search-row', { hasText: command })).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(input).toHaveCount(0)
}

test('duck music: the music alone dips under speech, comes back, and a second run changes nothing', async () => {
  test.setTimeout(240_000)
  const speech = { from: 4, to: 7 }
  const { layerId: music } = await importAndPlaceMedia(page, { mediaAbsPath: wav(path.join(dir, 'music.wav'), 12, sine(440, 0.2)) })
  const { layerId: voice } = await importAndPlaceMedia(page, { mediaAbsPath: wav(path.join(dir, 'voice.wav'), 12, (t) => (t >= speech.from && t < speech.to ? sine(2000, 0.3)(t) : 0)) })
  await call('update_layer_params', { layer_id: music, patch: { kind: 'Audio', role: 'music' } })
  await call('update_layer_params', { layer_id: voice, patch: { kind: 'Audio', role: 'dialogue' } })
  const flat = await exportPcm('flat.m4a')
  const gain = async () => (await layerOf(music)).params.gain_db
  // The command refuses while the waveform is still being built.
  await expect.poll(() => call('detect_pauses', { layer_id: voice }).then(() => 'ready', String), { timeout: 60_000 }).toBe('ready')
  await run('Duck music under speech')
  await expect.poll(async () => (await gain()).mode, { timeout: 20_000 }).toBe('Keyframed')
  const keys = await gain()
  const ducked = await exportPcm('ducked.m4a')
  const change = (hz: number, a: number, b: number) => partialDb(ducked.pcm, hz, a, b) - partialDb(flat.pcm, hz, a, b)
  expect(change(440, 1, 3), 'before speech').toBeCloseTo(0, 0)
  expect(change(440, 4.5, 6.5), 'under speech').toBeLessThan(-11)
  expect(change(440, 4.5, 6.5), 'under speech').toBeGreaterThan(-13)
  expect(change(440, 8.5, 11), 'after speech').toBeCloseTo(0, 0)
  expect(change(2000, 4.5, 6.5), 'the voice').toBeCloseTo(0, 0)

  await run('Duck music under speech')
  await page.waitForTimeout(1500)
  expect((await gain()).value.map((k: any) => [k.t_us, k.value])).toEqual(keys.value.map((k: any) => [k.t_us, k.value]))
  await call('undo', {})
  await expect.poll(async () => (await gain()).mode).toBe('Static')
})

test('EQ, compressor and normalize each change the exported sound as named', async () => {
  test.setTimeout(300_000)
  // A bass and a treble partial, 20 dB louder in the second half.
  const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath: wav(path.join(dir, 'mix.wav'), 10, (t) => (t < 5 ? 0.03 : 0.3) * (sine(60, 1)(t) + sine(1500, 1)(t))) })
  const dry = await exportPcm('dry.m4a')
  const at = (pcm: Float32Array, hz: number, half: 0 | 1) => partialDb(pcm, hz, half * 5 + 1.5, half * 5 + 4.5)
  const withEffect = async (kind: string, params: Record<string, number>) => {
    const { effect_id } = await call('add_effect', { layer_id: layerId, kind, params })
    const out = await exportPcm(`${kind}.m4a`)
    await call('delete_effect', { layer_id: layerId, effect_id })
    return out
  }

  const eq = await withEffect('audio.eq', { low: -12, mid: 6, mid_freq: 1500 })
  expect(at(eq.pcm, 60, 0) - at(dry.pcm, 60, 0), 'low shelf').toBeLessThan(-9)
  expect(at(eq.pcm, 1500, 0) - at(dry.pcm, 1500, 0), 'mid bell').toBeCloseTo(6, 0)

  const range = (pcm: Float32Array) => at(pcm, 1500, 1) - at(pcm, 1500, 0)
  const squeezed = await withEffect('audio.compressor', { threshold: -30, ratio: 4 })
  expect(range(squeezed.pcm), 'loud minus quiet').toBeLessThan(range(dry.pcm) - 6)
  expect(at(squeezed.pcm, 1500, 0) - at(dry.pcm, 1500, 0), 'under the threshold').toBeGreaterThan(-3)

  for (const target of [-23, -14]) {
    const { file } = await withEffect('audio.normalize', { target })
    expect(Math.abs(loudness(file) - target), `loudness ${loudness(file)} for ${target}`).toBeLessThan(2)
  }
})

test('a video clip offers its linked sound, and a voice effect added there reaches the export', async () => {
  test.setTimeout(240_000)
  const media = path.join(dir, 'talk.mp4')
  const tone = wav(path.join(dir, 'talk.wav'), 6, (t) => sine(50, 0.2)(t) + sine(1500, 0.2)(t))
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=30:d=6', '-i', tone, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', media])
  const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath: media })
  const dry = await exportPcm('dry-video.m4a')
  await page.evaluate((id) => (window as any).__weftcutTest.revealLayer({ layerId: id }), layerId)
  await page.locator('.weft-dock-tab-label', { hasText: 'Effect' }).click()
  await page.getByTestId('effect-side-sound').click()
  await page.getByTestId('effect-add').click()
  await page.getByTestId('effect-pick-audio.dehum').click()
  await expect(page.getByTestId('effect-row-0')).toContainText('Hum removal')
  expect((await layerOf(layerId)).effects, 'the video clip itself').toEqual([])
  const wet = await exportPcm('wet-video.m4a')
  const change = (hz: number) => partialDb(wet.pcm, hz, 2, 5) - partialDb(dry.pcm, hz, 2, 5)
  expect(change(50), 'the hum').toBeLessThan(-20)
  expect(change(1500), 'the voice').toBeCloseTo(0, 0)
})

test('mark beats: a marker on every click, also after a trim, and one undo', async () => {
  test.setTimeout(180_000)
  const period = 0.6 // 100 BPM
  const click = (t: number) => { const p = (t - 0.25 + period) % period; return 0.8 * Math.exp(-p * 40) * Math.sin(2 * Math.PI * 180 * p) }
  const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath: wav(path.join(dir, 'beat.wav'), 12, click) })
  await call('trim_layer', { layer_id: layerId, edge: 'in', t_edge_us: 1_000_000 })
  let found: any
  await expect.poll(async () => { try { found = await call('detect_beats', { layer_id: layerId }); return found.bpm } catch (e) { return String(e) } }, { timeout: 60_000 }).toBeCloseTo(100, 0)
  const offGrid = (us: number) => { const p = ((us / 1e6 - 0.25) % period + period) % period; return Math.min(p, period - p) }
  expect(Math.max(...found.t_beats_us.map(offGrid)), 'beats lie on the clicks').toBeLessThan(0.04)
  expect(found.t_beats_us.length).toBeGreaterThanOrEqual(17)
  expect(Math.min(...found.t_beats_us)).toBeGreaterThanOrEqual(1_000_000)

  await page.evaluate((id) => (window as any).__weftcutTest.revealLayer({ layerId: id }), layerId)
  const before = await rootSummary<any>(page)
  await run('Mark beats of selected clip')
  await expect.poll(async () => ((await rootSummary<any>(page)).markers ?? []).length - (before.markers ?? []).length, { timeout: 20_000 }).toBe(found.t_beats_us.length)
  await call('undo', {})
  await expect.poll(async () => ((await rootSummary<any>(page)).markers ?? []).length).toBe((before.markers ?? []).length)
})
