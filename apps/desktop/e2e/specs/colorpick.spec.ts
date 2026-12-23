// Chromakey eyedropper closed loop: pick a BLUE canvas → keyR/G/B land as one
// batched write → ONE undo reverts all three. Blue (not green) because the
// chroma defaults ARE green — a green pick would assert nothing.
import { test, expect } from '@playwright/test'
import { launchApp, newProject, invokeCmd, summary, tmpDir, waitForHook, importAndPlaceMedia, type CompositionSummary } from './helpers/driver'
import type { Animated } from '../../src/shared/keyframe'
import { writeFileSync } from 'node:fs'
import path from 'node:path'

function chromaParams(s: CompositionSummary, layerId: string): Record<string, Animated<number>> {
  for (const t of s.tracks) {
    for (const l of t.layers) {
      if (l.id === layerId) return l.effects?.[0]?.params ?? {}
    }
  }
  throw new Error(`layer ${layerId} not in summary`)
}

/// The eyedropper writes static keys; a keyframed one is a defect, not an
/// absent key.
function staticValue(track: Animated<number> | undefined): number | undefined {
  if (track?.mode === 'Keyframed') throw new Error(`expected a static key, got ${JSON.stringify(track)}`)
  return track?.value
}

/// Warm-up: force a real Pixi render and read back the center pixel through the
/// existing e2e composite-sample bridge (same one effects-smoke.spec.ts uses),
/// polling until it reads solid blue. The picker's own captureFrame() renders
/// whatever the LIVE Compositor currently holds; add_color_layer/add_effect
/// land via an async project:changed → setProject round trip, so without this
/// wait the picker can freeze a stale (pre-mutation) frame and sample the
/// dark preview letterbox surround instead of the color layer.
async function waitForBlueComposite(page: import('@playwright/test').Page): Promise<void> {
  const deadline = Date.now() + 15_000
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const r = await page.evaluate(async () => {
      try {
        const w = window as any
        if (typeof w.__weftcutTest?.weftcutSeekUs !== 'function') return null
        w.__weftcutTest.weftcutSeekUs(500_000)
        return (await w.__weftcutTest.weftcutSampleComposite(320, 180)) as { r: number; g: number; b: number; a: number }
      } catch {
        return null
      }
    })
    if (r && r.r === 0 && r.g === 0 && r.b === 255 && r.a === 255) return
    if (Date.now() > deadline) throw new Error('composite never rendered the blue color layer (warmup failed)')
    await page.waitForTimeout(300)
  }
}

async function setupDesktopPick() {
  const { app, page } = await launchApp()
  await newProject(page, {
    parentFolder: tmpDir('weftcut-screen-pick-'), name: 'screen-pick',
    canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 },
  })
  const layerId = await invokeCmd<string>(page, 'add_color_layer', {
    tStartUs: 0, durationUs: 2_000_000, color: { r: 0, g: 0, b: 255, a: 255 },
  })
  await invokeCmd(page, 'add_effect', { layerId, kind: 'chromakey' })
  await waitForBlueComposite(page)
  await waitForHook(page, 'revealLayer')
  await page.evaluate(id => (window as any).__weftcutTest.revealLayer({ layerId: id }), layerId)
  await page.locator('.weft-dock-tab-label', { hasText: 'Effect' }).click()
  return { app, page, layerId, button: page.getByTestId('effect-colorpick-0') }
}

for (const backend of ['auto', 'webgl'] as const) test(`colorpick: samples the actual effect input under grading, occlusion and transforms (${backend})`, async ({}, info) => {
  test.setTimeout(120_000)
  const { app, page } = await launchApp()
  page.on('console', message => {
    const text = message.text()
    if (text.includes('renderer=')) info.annotations.push({ type: 'renderer', description: text })
  })
  try {
    // Exercise Pixi's real WebGL fallback without changing product renderer
    // selection. This isolated page has no preview until newProject below.
    if (backend === 'webgl') await page.evaluate(() => Object.defineProperty(navigator, 'gpu', { value: undefined, configurable: true }))
    const folder = tmpDir('weftcut-effect-input-')
    await newProject(page, { parentFolder: folder, name: 'input', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    // Asymmetric pixels expose vertical flips, stale frame reads and offset
    // mistakes. The right half is transparent, not another selectable color.
    const png = await page.evaluate(() => {
      const c = document.createElement('canvas'); c.width = 64; c.height = 64
      const ctx = c.getContext('2d')!
      ctx.fillStyle = '#408020'; ctx.fillRect(0, 0, 32, 32)
      ctx.fillStyle = '#204080'; ctx.fillRect(0, 32, 32, 32)
      return c.toDataURL().split(',')[1]!
    })
    const file = path.join(folder, 'input.png'); writeFileSync(file, Buffer.from(png, 'base64'))
    const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath: file })
    // A 64×64 image at scale 2 has a 64 px centre offset from its top-left.
    // Keep the test picture at (100, 60) by placing its anchor at (164, 124).
    await invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'ImageOverlay', x: 164, y: 124, scale_x: 2, scale_y: 2 } })
    const grade = await invokeCmd<string>(page, 'add_effect', { layerId, kind: 'brightness' })
    await invokeCmd(page, 'update_effect', { layerId, effectId: grade, patch: { params: { amount: { mode: 'Static', value: 25 } } } })
    const key = await invokeCmd<string>(page, 'add_effect', { layerId, kind: 'chromakey' })
    const after = await invokeCmd<string>(page, 'add_effect', { layerId, kind: 'brightness' })
    await invokeCmd(page, 'update_effect', { layerId, effectId: after, patch: { params: { amount: { mode: 'Static', value: -50 } } } })
    const coverTrack = await invokeCmd<string>(page, 'add_track', {})
    await invokeCmd(page, 'add_color_layer', { trackId: coverTrack, tStartUs: 0, durationUs: 2_000_000, color: { r: 255, g: 0, b: 0, a: 255 } })
    await expect.poll(() => page.evaluate(async () => {
      try {
        const w = window as any; w.__weftcutTest.weftcutSeekUs(500_000)
        const p = await w.__weftcutTest.weftcutSampleComposite(120, 80)
        return [p.r, p.g, p.b]
      } catch { return null }
    }), { timeout: 15_000 }).toEqual([255, 0, 0])
    await waitForHook(page, 'revealLayer')
    await page.evaluate(id => (window as any).__weftcutTest.revealLayer({ layerId: id }), layerId)
    await page.locator('.weft-dock-tab-label', { hasText: 'Effect' }).click()
    const button = page.getByTestId('effect-colorpick-1')
    const targetParams = async () => (await summary(page)).tracks.flatMap(t => t.layers).find(l => l.id === layerId)!.effects.find(e => e.id === key)!.params
    const before = await targetParams()
    // Include LOD bypass, alpha, and rotation without changing the sampled
    // texture contract. Each pick still freezes once and commits one undo.
    for (const mode of ['enabled', 'disabled', 'half-preview', 'half-alpha', 'rotated']) {
      if (mode === 'disabled') await invokeCmd(page, 'update_effect', { layerId, effectId: key, patch: { enabled: false } })
      if (mode === 'half-preview') await invokeCmd(page, 'app_settings_set', { patch: { playback_resolution: 'half', preview_effects_enabled: false } })
      if (mode === 'half-alpha') await invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'ImageOverlay', opacity: .5 } })
      if (mode === 'rotated') {
        await invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'ImageOverlay', opacity: 1 } })
        await invokeCmd(page, 'update_layer_param_track', { layerId, paramKey: 'rotation_deg', track: { mode: 'Static', value: 90 } })
      }
      await button.click()
      const overlay = page.getByTestId('colorpick-overlay'); await expect(overlay).toBeVisible()
      const box = (await page.locator('canvas').first().boundingBox())!
      const scale = Math.min(box.width / 640, box.height / 360)
      const point = (x: number, y: number) => ({ x: box.x + (box.width - 640 * scale) / 2 + x * scale,
        y: box.y + (box.height - 360 * scale) / 2 + y * scale })
      const hover = async (x: number, y: number, hex: string) => {
        const p = point(x, y); await page.mouse.move(p.x, p.y)
        await expect(page.getByTestId('colorpick-hex'), mode).toHaveText(hex)
      }
      const top: readonly [number, number] = mode === 'rotated' ? [208, 80] : [120, 80]
      const bottom: readonly [number, number] = mode === 'rotated' ? [128, 80] : [120, 160]
      const hex = mode === 'half-alpha' ? '#285014' : '#50a028'
      await hover(...top, hex)
      await hover(...bottom, mode === 'half-alpha' ? '#142850' : '#2850a0')
      await hover(...top, hex) // frozen, despite live chromakey hover
      expect(await targetParams()).toEqual(before)
      for (const [x, y] of [[20, 20], mode === 'rotated' ? [208, 160] : [200, 80]]) {
        const p = point(x!, y!); await page.mouse.click(p.x, p.y)
        await expect(overlay).toBeVisible() // outside target / transparent half
      }
      const p = point(...top); await page.mouse.click(p.x, p.y)
      await expect(overlay).toBeHidden()
      // All three keys, each the picked channel / 255 to three decimals.
      const picked = mode === 'half-alpha' ? [.157, .314, .078] : [.314, .627, .157]
      await expect.poll(async () => {
        const { keyR, keyG, keyB } = await targetParams()
        return { keyR, keyG, keyB }
      }).toEqual({
        keyR: { mode: 'Static', value: picked[0] },
        keyG: { mode: 'Static', value: picked[1] },
        keyB: { mode: 'Static', value: picked[2] },
      })
      await invokeCmd(page, 'project_undo', {})
      expect(await targetParams()).toEqual(before)
    }
    if (backend === 'webgl') expect(info.annotations.some(a => a.type === 'renderer' && a.description?.includes('renderer=1'))).toBe(true)
  } finally { await app.close() }
})

test('colorpick: desktop capture failure returns to usable in-app picking @serial', async () => {
  test.setTimeout(120_000)
  const { app, page, layerId, button } = await setupDesktopPick()
  try {
    await app.evaluate(({ desktopCapturer }) => {
      desktopCapturer.getSources = async () => { throw new Error('injected capture failure') }
    })
    await button.click()
    await expect(page.getByTestId('colorpick-overlay')).toBeVisible()
    await page.keyboard.press('s')
    await expect(page.getByTestId('colorpick-overlay').getByRole('alert')).toContainText('Could not capture the screen')
    await expect(page.getByTestId('colorpick-overlay')).toBeVisible()
    const box = await page.locator('canvas').first().boundingBox()
    if (!box) throw new Error('No preview canvas')
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await expect.poll(async () => staticValue(chromaParams(await summary(page), layerId).keyB)).toBe(1)
    await invokeCmd(page, 'project_undo', {})
    expect(chromaParams(await summary(page), layerId)).toEqual({})
  } finally { await app.close() }
})

test('colorpick: a pick outside the app reads the pixel on the screen @serial', async () => {
  test.setTimeout(120_000)
  const { app, page, layerId, button } = await setupDesktopPick()
  try {
    // Fixed over the app, so the color on the screen is known and is not the preview's.
    await page.evaluate(() => {
      const patch = document.createElement('div')
      patch.style.cssText = 'position:fixed;left:200px;top:200px;width:80px;height:80px;background:#ff0000;z-index:99999;pointer-events:none'
      document.body.append(patch)
    })
    await button.click()
    await expect(page.getByTestId('colorpick-overlay')).toBeVisible()
    const opened = app.waitForEvent('window')
    await page.keyboard.press('s')
    const overlay = await opened
    // Shown only once it can take a click; its canvas is there before.
    await expect.poll(() => app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().some(win => win.webContents.getURL().endsWith('screen-pick.html') && win.isVisible()))).toBe(true)
    const at = await app.evaluate(({ BrowserWindow, screen }) => {
      const app = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().endsWith('index.html'))!.getBounds()
      const display = screen.getDisplayMatching(app).bounds
      return { x: app.x - display.x + 240, y: app.y - display.y + 240 }
    })
    await overlay.mouse.move(at.x, at.y)
    await overlay.mouse.click(at.x, at.y)
    await expect.poll(async () => {
      const { keyR, keyG, keyB } = chromaParams(await summary(page), layerId)
      return [keyR, keyG, keyB].map(value => value === undefined ? 0 : staticValue(value))
    }).toEqual([1, 0, 0])
  } finally { await app.close() }
})
