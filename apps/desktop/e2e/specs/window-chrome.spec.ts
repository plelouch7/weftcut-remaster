import { test, expect } from '@playwright/test'

import { LAYOUT_THEMES } from '../../src/shared/layout-theme'
import { invokeCmd, launchApp } from './helpers/driver'

/// The startup screen's title strip.
const TITLEBAR = '.startup-titlebar'

test('startup caption keeps its edge inset and groups its actions across layout themes', async () => {
  const { app, page } = await launchApp()
  try {
    await expect(page.locator('.startup-titlebar-actions')).toBeVisible()
    await expect(page.locator('.splash-screen')).toHaveCount(0)
    // The edge inset is one value whatever the theme scales: read off the
    // first theme, held by every other.
    let firstInset: number | null = null
    for (const [layout_theme, { fontScale: scale }] of Object.entries(LAYOUT_THEMES)) {
      await invokeCmd(page, 'app_settings_set', { patch: { layout_theme } })
      await expect(page.locator('html')).toHaveAttribute('data-layout-theme', layout_theme)
      const metrics = await page.locator(TITLEBAR).evaluate(bar => {
        const rect = bar.getBoundingClientRect()
        const style = getComputedStyle(bar)
        const settings = bar.querySelector('.startup-settings-toggle')!.getBoundingClientRect()
        const report = bar.querySelector('.startup-report-toggle')!.getBoundingClientRect()
        const last = bar.querySelector('.window-controls') ?? bar.querySelector('.startup-locale-toggle')!
        return {
          inset: parseFloat(style.getPropertyValue('--app-chrome-inset')),
          padLeft: parseFloat(style.paddingLeft),
          left: settings.left - rect.left,
          gap: report.left - settings.right,
          right: rect.right - last.getBoundingClientRect().right,
        }
      })
      expect(metrics.inset).toBeGreaterThan(0)
      firstInset ??= metrics.inset
      expect(metrics.inset, `${layout_theme} keeps the edge inset`).toBe(firstInset)
      // Chromium can round bounding boxes at fractional display scales.
      expect(Math.abs(metrics.left - metrics.padLeft)).toBeLessThan(0.5)
      expect(Math.abs(metrics.gap - 8 * scale)).toBeLessThan(0.5)
      expect(metrics.padLeft).toBe(metrics.inset)
      expect(Math.abs(metrics.right)).toBeLessThan(0.5)
    }
    await page.locator(TITLEBAR).screenshot({ path: test.info().outputPath('startup-titlebar.png') })
  } finally {
    await app.close()
  }
})
