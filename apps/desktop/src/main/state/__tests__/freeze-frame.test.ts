// `freeze_frame` (docs/features.md#freeze-frame): a cut, room on every track
// and a still in it, as one recorded edit.
import { describe, it, expect } from 'vitest'
import { createActor, type ActorHandle } from '../actor'
import { seededGen } from '../ids'
import { blankProject, type Layer, type Project, type VideoClipParams } from '../model'
import { contentAt, layerRate } from '../../../renderer/layerTiming'
import { exactTime, floorTime } from '../../../renderer/timeMapping'
import { root } from './fixtures/project'

const AV = '00000000-0000-0000-0000-0000000000ab'
const S = 1_000_000

function setup(fps?: { num: number; den: number }) {
  const gen = seededGen()
  const a = createActor({ initial: blankProject(gen, 'freeze'), idGen: gen, clock: () => '<TS>' })
  if (fps) val(a.dispatch('set_composition', { fps }))
  a.dispatch('add_media', { id: AV, kind: 'Video', duration_us: 60 * S, with_audio: true })
  const [tA, tB] = root(a.snapshot()).tracks.map((t) => t.id)
  return { a, tA, tB }
}
const val = (r: ReturnType<ActorHandle['dispatch']>): unknown => { if (!r.ok) throw new Error(JSON.stringify(r.error)); return r.value }
const add = (a: ActorHandle, kind: 'video' | 'audio', track: string, s: number, e: number, srcIn = 0) =>
  val(a.dispatch('add_layer', { track, kind, media: AV, src_in_us: srcIn, src_out_us: srcIn + e - s, t_start_us: s, t_end_us: e })) as string
const color = (a: ActorHandle, track: string, s: number, e: number) => val(a.dispatch('add_layer', { track, kind: 'color', t_start_us: s, t_end_us: e })) as string
interface Frozen { cut: { left: string; right: string }[]; holds: string[]; t_start_us: number; t_end_us: number }
const freeze = (a: ActorHandle, layers: string[], at: number, duration = 3 * S, escape = false) =>
  a.dispatch('freeze_frame', { layers, at_t_us: at, duration_us: duration, escape_link: escape })
const layerOf = (p: Project, id: string): Layer => root(p).tracks.flatMap((t) => t.layers).find((l) => l.id === id)!
const span = (p: Project, id: string) => { const l = layerOf(p, id); return [l.t_start_us, l.t_end_us] }

describe('freeze_frame', () => {
  it('holds the picture at the cut, resumes from it, and pushes every track', () => {
    const { a, tA, tB } = setup()
    const clip = add(a, 'video', tA, 0, 4 * S, 10 * S)
    const after = color(a, tA, 4 * S, 5 * S)
    const music = add(a, 'audio', tB, 0, 5 * S)
    const r = val(freeze(a, [clip], S)) as Frozen
    const p = a.snapshot()
    expect(span(p, clip)).toEqual([0, S])
    expect(span(p, r.holds[0])).toEqual([S, 4 * S])
    expect(span(p, r.cut[0].right)).toEqual([4 * S, 7 * S])
    expect(span(p, after)).toEqual([7 * S, 8 * S])
    expect(span(p, music)).toEqual([0, 5 * S])
    expect(layerOf(p, r.cut[0].right).params).toMatchObject({ src_in_us: 11 * S, src_out_us: 14 * S })
    expect(root(p).duration_us).toBe(8 * S)
  })

  // Decoded frames are stamped in whole microseconds, so a hold whose source
  // times all floor to one microsecond can only ever pick one picture.
  it.each([[30, 1], [30000, 1001], [24000, 1001], [60, 1]])('reads one source microsecond over the whole hold at %d/%d fps', (num, den) => {
    const { a, tA } = setup({ num, den })
    const clip = add(a, 'video', tA, 0, 4 * S)
    val(a.dispatch('retime_layers', { layers: [clip], target: { kind: 'Rate', value: { num: 3, den: 7 } } }))
    const rate = layerRate(layerOf(a.snapshot(), clip).params)
    const r = val(freeze(a, [clip], 1_234_567)) as Frozen
    const p = a.snapshot()
    const hold = layerOf(p, r.holds[0])
    const resumed = layerOf(p, r.cut[0].right)
    const first = floorTime(contentAt(hold.params as VideoClipParams, exactTime(0)))
    const last = floorTime(contentAt(hold.params as VideoClipParams, exactTime(hold.t_end_us - hold.t_start_us - 1)))
    expect(last).toBe(first)
    expect(first).toBe((resumed.params as VideoClipParams).src_in_us)
    expect(resumed.t_start_us).toBe(hold.t_end_us)
    expect(layerRate(resumed.params)).toEqual(rate)
  })

  it('stops the animation at its value on the cut and fades nowhere', () => {
    const { a, tA } = setup()
    const clip = add(a, 'video', tA, 0, 4 * S)
    val(a.dispatch('update_layer_params', { layer: clip, patch: { kind: 'VideoClip', fade_in_us: S, fade_out_us: S } }))
    for (const [t, value] of [[0, 0], [2 * S, 1]] as const)
      expect(a.mcpCall('set_keyframe', JSON.stringify({ layer_id: clip, param_key: 'opacity', t_us: t, value }))).toMatchObject({ ok: true })
    const r = val(freeze(a, [clip], S)) as Frozen
    const params = layerOf(a.snapshot(), r.holds[0]).params as VideoClipParams
    expect(params.opacity).toEqual({ mode: 'Static', value: 0.5 })
    expect([params.fade_in_us, params.fade_out_us]).toEqual([0, 0])
  })

  it('cuts linked audio in step and leaves it silent under the hold', () => {
    const { a, tA } = setup()
    const v = add(a, 'video', tA, 0, 4 * S)
    const s = add(a, 'audio', tA, 0, 4 * S)
    val(a.dispatch('links_create', { layers: [v, s] }))
    const r = val(freeze(a, [v], S)) as Frozen
    const p = a.snapshot()
    expect(r.holds).toHaveLength(1)
    expect(root(p).tracks.flatMap((t) => t.layers).filter((l) => l.params.kind === 'Audio').map((l) => [l.t_start_us, l.t_end_us])).toEqual([[0, S], [4 * S, 7 * S]])
    expect(root(p).links.map((l) => l.members.length)).toEqual([2, 2])
  })

  it('leaves linked audio whole when the link is escaped', () => {
    const { a, tA } = setup()
    const v = add(a, 'video', tA, 0, 4 * S)
    const s = add(a, 'audio', tA, 0, 4 * S)
    val(a.dispatch('links_create', { layers: [v, s] }))
    val(freeze(a, [v], S, 3 * S, true))
    expect(span(a.snapshot(), s)).toEqual([0, 4 * S])
  })

  it('is one undo step, and the hold can be trimmed longer, split and frozen again', () => {
    const { a, tA } = setup()
    const clip = add(a, 'video', tA, 0, 4 * S)
    const before = a.snapshot()
    const len = a.historyStatus().len
    const r = val(freeze(a, [clip], 2 * S)) as Frozen
    expect(a.historyStatus().len).toBe(len + 1)
    val(a.dispatch('undo', {}))
    expect(root(a.snapshot()).tracks).toEqual(root(before).tracks)
    val(a.dispatch('redo', {}))
    val(a.dispatch('trim_layer', { layer: r.holds[0], edge: 'out', new_t_us: 4 * S }))
    val(a.dispatch('trim_layer', { layer: r.holds[0], edge: 'out', new_t_us: 5 * S }))
    val(a.dispatch('split_layer', { layer: r.holds[0], at_t_us: 3 * S }))
    val(freeze(a, [r.holds[0]], 2.5 * S))
    val(a.dispatch('delete_layers', { layers: [r.cut[0].right] }))
    val(a.dispatch('trim_layer', { layer: r.holds[0], edge: 'in', new_t_us: 2.2 * S }))
  })

  it.each([
    ['a layer that is not a video clip', 'color', S, S],
    ['a hold shorter than a frame', 'video', S, 1],
    ['a time on the clip edge', 'video', 0, S],
  ] as const)('refuses %s and records nothing', (_, kind, at, duration) => {
    const { a, tA } = setup()
    const id = kind === 'color' ? color(a, tA, 0, 4 * S) : add(a, 'video', tA, 0, 4 * S)
    const before = a.snapshot()
    expect(freeze(a, [id], at, duration)).toMatchObject({ ok: false })
    expect(a.snapshot()).toBe(before)
  })

  it('refuses a cut inside a transition', () => {
    const { a, tA } = setup()
    const one = add(a, 'video', tA, 0, 4 * S)
    const two = add(a, 'video', tA, 4 * S, 8 * S, 20 * S)
    val(a.dispatch('add_transition', { from: one, to: two, duration_us: S, placement: 'extend' }))
    const tr = root(a.snapshot()).transitions[0]
    const at = layerOf(a.snapshot(), tr.to_layer).t_start_us + S / 2
    expect(freeze(a, [one, two], at)).toMatchObject({ ok: false })
  })

  it('answers the agent with the hold, its span and the halves, 3 s by default', () => {
    const { a, tA } = setup()
    const clip = add(a, 'video', tA, 0, 4 * S)
    const r = a.mcpCall('freeze_frame', JSON.stringify({ layer_id: clip, t_us: S + 5 })) as { ok: boolean; result: { content: { text: string }[] } }
    expect(r).toMatchObject({ ok: true })
    const text = JSON.stringify(r)
    for (const part of ['t_start_us', String(4 * S), 'adjusted', clip]) expect(text).toContain(part)
  })
})
