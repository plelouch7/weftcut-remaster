// `apply_lut` (docs/features.md#color-grading): the file is checked, kept in
// the project's `LUTs/` and drawn by one recorded edit.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createActor, type ActorHandle } from '../actor'
import { seededGen } from '../ids'
import { applyLut, readLut } from '../lut'
import { blankProject, type Effect } from '../model'
import { parseProject } from '../serialize'
import { root } from './fixtures/project'

const CUBE = 'LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n'
let base: string, project: string, actor: ActorHandle, layer: string

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'weftcut-lut-'))
  project = path.join(base, 'project')
  mkdirSync(project)
  const gen = seededGen()
  actor = createActor({ initial: blankProject(gen, 'lut'), idGen: gen, clock: () => '<TS>' })
  layer = val(actor.dispatch('add_layer', { track: root(actor.snapshot()).tracks[0]!.id, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })) as string
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

const val = (r: ReturnType<ActorHandle['dispatch']>): unknown => { if (!r.ok) throw new Error(JSON.stringify(r.error)); return r.value }
const file = (name: string, text = CUBE) => { const p = path.join(base, name); writeFileSync(p, text); return p }
const apply = async (args: Record<string, unknown>) => JSON.parse(await applyLut({ layer_id: layer, ...args }, { actor, workspaceDir: () => project })) as { effect_id: string; lut: string; params: { amount: number } }
const effects = (): Effect[] => root(actor.snapshot()).tracks.flatMap((t) => t.layers).find((l) => l.id === layer)!.effects
const stored = () => (existsSync(path.join(project, 'LUTs')) ? readdirSync(path.join(project, 'LUTs')) : [])

describe('apply_lut', () => {
  it('copies the file and adds the effect as one undo step', async () => {
    const made = await apply({ path: file('Teal Orange.cube'), amount: 60 })
    expect(made.lut).toMatch(/^Teal Orange-[0-9a-f]{8}\.cube$/)
    expect(made.params.amount).toBe(60)
    expect(effects()).toMatchObject([{ id: made.effect_id, kind: 'lut', lut: made.lut }])
    expect(stored()).toEqual([made.lut])
    expect(await readLut(project, made.lut)).toBe(CUBE)
    val(actor.dispatch('undo', {}))
    expect(effects()).toEqual([])
  })

  it('keeps one copy of the same file, and both of two files of one name', async () => {
    const source = file('look.cube')
    const first = await apply({ path: source })
    expect((await apply({ path: source })).lut).toBe(first.lut)
    expect((await apply({ path: path.join(project, 'LUTs', first.lut) })).lut).toBe(first.lut)
    writeFileSync(source, CUBE.replace('1 1 1', '0 0 0'))
    const second = await apply({ path: source })
    expect(second.lut).not.toBe(first.lut)
    expect(stored().sort()).toEqual([first.lut, second.lut].sort())
  })

  it('repoints an existing effect and keeps its amount', async () => {
    const made = await apply({ path: file('a.cube'), amount: 30 })
    const again = await apply({ path: file('b.cube'), effect_id: made.effect_id })
    expect(again).toMatchObject({ effect_id: made.effect_id, params: { amount: 30 } })
    expect(effects()).toHaveLength(1)
    expect(effects()[0]!.lut).toBe(again.lut)
  })

  it('refuses a file it cannot use by its reason, and writes nothing', async () => {
    const cases: Array<[string, string]> = [
      [path.join(base, 'absent.cube'), 'unreadable'], [base, 'unreadable'],
      [file('notes.cube', 'hello'), 'not_cube'], [file('curve.cube', 'LUT_1D_SIZE 2\n0 0 0\n1 1 1'), 'one_dimensional'],
    ]
    const before = actor.snapshot()
    for (const [p, reason] of cases)
      await expect(apply({ path: p })).rejects.toThrow(new RegExp(`"LutRefused".*"reason":"${reason}"`))
    expect(actor.snapshot()).toBe(before)
    expect(stored()).toEqual([])
  })

  it('refuses an effect of another kind, a bad amount and an unknown layer before copying', async () => {
    const source = file('look.cube')
    const blur = val(actor.dispatch('add_effect', { layer, kind: 'blur' })) as string
    await expect(apply({ path: source, effect_id: blur })).rejects.toThrow(/'blur' effect, not a 'lut'/)
    await expect(apply({ path: source, amount: 140 })).rejects.toThrow(/amount/)
    await expect(apply({ path: source, layer_id: '00000000-0000-7000-8000-0000000000ff' })).rejects.toThrow(/LayerNotFound/)
    expect(stored()).toEqual([])
  })
})

describe('stored LUT names', () => {
  it('reads nothing outside the LUTs folder', async () => {
    file('secret.cube')
    expect(await readLut(project, '../../secret.cube')).toBeNull()
    expect(await readLut(project, path.join(base, 'secret.cube'))).toBeNull()
    expect(await readLut(null, 'look.cube')).toBeNull()
  })

  it('survives save and open, and a project naming a path is refused', async () => {
    const { lut } = await apply({ path: file('look.cube') })
    const raw = JSON.stringify(actor.snapshot())
    const back = parseProject(JSON.parse(raw))
    expect(root(back).tracks.flatMap((t) => t.layers).find((l) => l.id === layer)!.effects[0]!.lut).toBe(lut)
    expect(() => parseProject(JSON.parse(raw.replace(lut, '../evil.cube')))).toThrow(/lut must be the name of a \.cube file/)
  })
})
