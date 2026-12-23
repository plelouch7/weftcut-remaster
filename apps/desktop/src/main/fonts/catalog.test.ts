// @vitest-environment node
// What the adapter decides itself. Scanning, records and the bytes of a face
// are tested where they live: native/src/fonts/.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveFace } from '../../shared/fonts/resolve.js'
import { FontCatalog, systemFontDirs } from './catalog.js'
import { fakeFont, fakeFonts } from './testing/fakeFonts.js'

let root: string
let systemDir: string
let projectDir: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-font-catalog-'))
  systemDir = path.join(root, 'system')
  projectDir = path.join(root, 'Fonts')
  fs.mkdirSync(systemDir)
  fs.mkdirSync(projectDir)
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const install = (dir: string, name: string, ...faces: Parameters<typeof fakeFont>) => fs.writeFileSync(path.join(dir, name), fakeFont(...faces))
const newCatalog = () => new FontCatalog({ systemDirs: [systemDir], recordFile: path.join(root, 'records.json'), generation: 'test' }, fakeFonts)

describe('the index', () => {
  it('crosses from the addon once per revision, and again when the revision moved', async () => {
    install(systemDir, 'a.ttf', { family: 'Alpha', chars: 'a' })
    const crossed = vi.spyOn(fakeFonts.FontCatalog.prototype, 'index')
    const catalog = newCatalog()
    expect(catalog.index()).toMatchObject({ complete: false, faces: [] })
    await catalog.scanSystem()
    const scanned = catalog.index()
    expect(scanned.faces.map(f => f.families)).toEqual([['Alpha']])
    expect(catalog.index()).toBe(scanned)
    expect(crossed).toHaveBeenCalledTimes(2)
  })

  it('a project face wins over a system face of the same identity', async () => {
    install(systemDir, 'a.ttf', { family: 'Example', chars: 'a' })
    install(projectDir, 'b.ttf', { family: 'Example', chars: 'ab' })
    const catalog = newCatalog()
    await catalog.scanSystem()
    catalog.setProjectDir(projectDir)
    await catalog.rescanProject()
    const picked = resolveFace(catalog.index().faces, 'Example', 400, false)!
    expect(picked.source).toBe('project')
    expect(catalog.faceFile(picked.sha256)).toEqual({ file: path.join(projectDir, 'b.ttf'), ttcIndex: null })
  })
})

it('reads a face\'s coverage once, and asks again after a failed read', async () => {
  install(systemDir, 'a.ttf', { family: 'Alpha', chars: 'a' })
  const read = vi.spyOn(fakeFonts.FontCatalog.prototype, 'faceCoverage')
  const catalog = newCatalog()
  await catalog.scanSystem()
  const sha = catalog.index().faces[0]!.sha256
  read.mockResolvedValueOnce(null)
  expect(await catalog.faceCoverage(sha)).toBeNull()
  const coverage = await catalog.faceCoverage(sha)
  expect(coverage?.ranges).toEqual(Uint32Array.of(0x61, 0x61))
  expect(await catalog.faceCoverage(sha)).toBe(coverage)
  expect(read).toHaveBeenCalledTimes(2)
})

it('lists each face family once, sorted, without bundled families', async () => {
  install(systemDir, 'b1.ttf', { family: 'Beta', chars: '' })
  install(systemDir, 'b2.ttf', { family: 'beta', weight: 700, chars: '' })
  install(systemDir, 'a.ttf', { family: 'Alpha', chars: '' })
  install(systemDir, 'bundled.ttf', { family: 'Liberation Sans', chars: '' })
  install(projectDir, 'c.ttf', { family: 'Gamma', chars: '' })
  const catalog = newCatalog()
  await catalog.scanSystem()
  catalog.setProjectDir(projectDir)
  await catalog.rescanProject()
  expect(catalog.listFamilies()).toEqual(['Alpha', 'Beta', 'Gamma'])
})

describe('systemFontDirs', () => {
  it('WEFTCUT_E2E_FONT_DIRS replaces the platform directories in E2E builds only', () => {
    const dirs = [path.join(root, 'a'), path.join(root, 'b')]
    vi.stubEnv('WEFTCUT_E2E_FONT_DIRS', dirs.join(path.delimiter))
    vi.stubEnv('WEFTCUT_E2E_BUILD', '1')
    expect(systemFontDirs()).toEqual(dirs)
    vi.stubEnv('WEFTCUT_E2E_BUILD', '0')
    expect(systemFontDirs()).not.toEqual(dirs)
  })
})
