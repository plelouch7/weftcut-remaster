// `apply_matte` (docs/features.md#background-removal): the matte is checked, kept
// in the project's `Mattes/` and drawn by one recorded edit.
import { deflateSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { encodeMatte } from '../../../shared/effects/matte'
import { createActor, type ActorHandle } from '../actor'
import { seededGen } from '../ids'
import { applyMatte, readMatte } from '../matte'
import { blankProject, type Effect } from '../model'
import { applyAddLayer } from '../mutations/add'
import { mediaItemTemplate, videoClipParams } from '../mutations/media'
import { parseProject } from '../serialize'
import { root } from './fixtures/project'

let base: string, project: string, actor: ActorHandle, media: string, layer: string, effect: string

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'weftcut-matte-'))
  project = path.join(base, 'project')
  mkdirSync(project)
  const gen = seededGen(), initial = blankProject(gen, 'matte')
  media = gen()
  initial.media_pool[media] = mediaItemTemplate(media, 'Video', 30_000_000, true)
  layer = applyAddLayer(initial, gen, root(initial).tracks[0]!.id, videoClipParams(media, 5_000_000, 11_000_000), 0, 6_000_000)
  actor = createActor({ initial, idGen: gen, clock: () => '<TS>' })
  effect = val(actor.dispatch('add_effect', { layer, kind: 'remove_background' })) as string
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

const val = (r: ReturnType<ActorHandle['dispatch']>): unknown => { if (!r.ok) throw new Error(JSON.stringify(r.error)); return r.value }
const matte = (of = media) => encodeMatte(of, 2, 2, [{ ptsUs: 0, deflated: deflateSync(new Uint8Array(4)) }])
const apply = (args: Record<string, unknown> = {}) => applyMatte({ layerId: layer, effectId: effect, data: matte(), ...args }, { actor, workspaceDir: () => project })
const effects = (): Effect[] => root(actor.snapshot()).tracks.flatMap((t) => t.layers).find((l) => l.id === layer)!.effects
const stored = () => (existsSync(path.join(project, 'Mattes')) ? readdirSync(path.join(project, 'Mattes')) : [])

describe('apply_matte', () => {
  it('keeps the file once and points the effect at it in one undo step', async () => {
    const { matte: name } = await apply()
    expect(await apply()).toEqual({ matte: name })
    expect(stored()).toEqual([name])
    expect(effects()).toMatchObject([{ id: effect, matte: name }])
    expect(new Uint8Array((await readMatte(project, name))!)).toEqual(matte())
    const back = parseProject(JSON.parse(JSON.stringify(actor.snapshot())))
    expect(root(back).tracks.flatMap((t) => t.layers).find((l) => l.id === layer)!.effects[0]!.matte).toBe(name)
  })

  it('refuses what it cannot draw, and writes nothing', async () => {
    const blur = val(actor.dispatch('add_effect', { layer, kind: 'blur' })) as string
    await expect(apply({ effectId: blur })).rejects.toThrow(/Not a background removal effect/)
    await expect(apply({ data: new Uint8Array([1, 2, 3]) })).rejects.toThrow(/Not a matte/)
    await expect(apply({ data: matte('another') })).rejects.toThrow(/no longer plays/)
    await expect(apply({ layerId: '00000000-0000-7000-8000-0000000000ff' })).rejects.toThrow(/LayerNotFound/)
    expect(stored()).toEqual([])
  })

  it('reads nothing outside the Mattes folder, and refuses a project naming a path', async () => {
    writeFileSync(path.join(base, '0123456789abcdef.matte'), 'x')
    expect(await readMatte(project, '../../0123456789abcdef.matte')).toBeNull()
    const { matte: name } = await apply()
    const raw = JSON.stringify(actor.snapshot())
    expect(() => parseProject(JSON.parse(raw.replace(name, '../evil.matte')))).toThrow(/matte must be the name of a file/)
  })
})
