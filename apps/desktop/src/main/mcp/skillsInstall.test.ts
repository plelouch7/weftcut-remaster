import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { installSkills, type MirrorSkills } from './skillsInstall.js'

const base = { resourcesSkills: '/opt/WeftCut/skills', devSkills: '/home/u/repo/out/skills', isPackaged: true, userDataDir: '/home/u/profile' }
const dir = path.join(base.userDataDir, 'skills')
const answers = (result: Awaited<ReturnType<MirrorSkills>>): MirrorSkills => () => Promise.resolve(result)

// What reaches the disk is the native side's (native/src/companions.rs).
describe('installSkills', () => {
  it('mirrors the packaged tree, or the dev one, into <userData>/skills', async () => {
    const asked: unknown[] = []
    const mirror: MirrorSkills = (...args) => { asked.push(args); return Promise.resolve({ fault: null, usable: true }) }
    expect(await installSkills(base, mirror)).toEqual({ state: 'current', dir })
    await installSkills({ ...base, isPackaged: false }, mirror)
    expect(asked).toEqual([[base.resourcesSkills, dir, 'weftcut'], [base.devSkills, dir, 'weftcut']])
  })

  it('names the fault so dev-before-build reads differently from a broken install', async () => {
    const missing = answers({ fault: 'missing', usable: false })
    expect(await installSkills({ ...base, isPackaged: false }, missing)).toEqual({ state: 'unavailable', dir: null, fault: 'not_built' })
    expect(await installSkills(base, missing)).toEqual({ state: 'unavailable', dir: null, fault: 'bundle_missing' })
  })

  it('hands out an earlier launch copy as stale rather than as this version', async () => {
    for (const fault of ['incomplete', 'copy_failed']) {
      expect(await installSkills(base, answers({ fault, usable: true }))).toEqual({ state: 'stale', dir, fault })
    }
  })

  it('reports copy_failed when the copy cannot even be tried', async () => {
    expect(await installSkills(base, () => Promise.reject(new Error('gone')))).toEqual({ state: 'unavailable', dir: null, fault: 'copy_failed' })
  })
})
