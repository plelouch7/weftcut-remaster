import { test, expect } from '@playwright/test'
import path from 'node:path'
import { launchApp, tmpDir } from './helpers/driver'

// Large bytes cross between the page and the host in memory both have mapped
// (src/shell/shared.ts). The first round goes through the socket while the
// memory is being made, the later ones through the memory.
test('large bytes arrive whole in both directions, over the socket and shared memory', async () => {
  const dir = tmpDir('wc-shared-')
  const { app, page } = await launchApp()
  try {
    const wrong = await page.evaluate(async (dir) => {
      const wrong: string[] = []
      const fill = (length: number, seed: number) => Uint8Array.from({ length }, (_, i) => (i * 31 + (i >> 8) + seed) & 255)
      const round = async (name: string, length: number, seed: number) => {
        const file = `${dir}/${name}.bin`
        const sent = fill(length, seed)
        await window.api.fs.writeFile(file, sent)
        const back = await window.api.fs.readFile(file)
        if (back.length !== length || back.some((byte, i) => byte !== sent[i])) wrong.push(name)
      }
      for (let i = 0; i < 6; i++) await round(`one-${i}`, 3_000_001 + i, i)
      // Several under way at once, and one larger than its half of the memory.
      await Promise.all(Array.from({ length: 12 }, (_, i) => round(`many-${i}`, 12_441_600, i)))
      await round('larger', 100 * 1024 * 1024, 9)
      return wrong
    }, dir.replaceAll(path.sep, '/'))
    expect(wrong).toEqual([])
  } finally {
    await app.close()
  }
})
