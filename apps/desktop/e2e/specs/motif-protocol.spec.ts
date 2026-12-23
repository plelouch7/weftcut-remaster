import { test, expect } from '@playwright/test'
import { launchApp } from './helpers/driver'

test('motif: protocol serves the library under <id>--library; a bare id is the open project\'s, so none is served without one', async () => {
  // No project is open on the start screen.
  const { app, page } = await launchApp()
  try {
    const res = await page.evaluate(async () => {
      const library = (window as any).__WEFTCUT_SCHEMES__.motif
      const ok = await fetch(`${library}/countdown--library/index.html`)
      const body = await ok.text()
      const project = await fetch(`${library}/countdown/index.html`)
      const miss = await fetch(`${library}/nope--library/index.html`)
      return { okStatus: ok.status, hasDefine: body.includes('motif.define'), projectStatus: project.status, missStatus: miss.status }
    })
    expect(res.okStatus).toBe(200)
    expect(res.hasDefine).toBe(true)
    expect(res.projectStatus, 'a built-in id never wins over the project: with none open it names nothing').toBe(404)
    expect(res.missStatus).toBe(404)
  } finally {
    await app.close()
  }
})
