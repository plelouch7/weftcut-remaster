import { test, expect } from '@playwright/test'

import { launchApp } from './helpers/driver'
import { clipboardText } from './helpers/windows'

// Every copy affordance in the renderer (log console, About dialog, agent
// settings) goes through `navigator.clipboard`. This is the one real-engine
// check that the web API reaches the OS clipboard from the webview —
// no unit test can stand in for it. It overwrites the machine's clipboard with
// a throwaway token when run locally.

test('navigator.clipboard writes reach the OS clipboard', async () => {
  const { app, page } = await launchApp()
  try {
    // Clipboard access is gated on document focus; make sure the window has it.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.focus())
    await page.bringToFront()
    await expect.poll(() => page.evaluate(() => document.hasFocus()), { timeout: 5_000 }).toBe(true)

    const token = `weftcut-clipboard-${Date.now()}-${Math.random().toString(36).slice(2)}`
    await page.evaluate((t) => navigator.clipboard.writeText(t), token)

    // Oracle: what the OS holds.
    await expect.poll(clipboardText, { timeout: 5_000 }).toBe(token)

  } finally {
    await app.close()
  }
})
