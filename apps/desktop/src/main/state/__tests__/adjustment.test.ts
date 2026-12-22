// Adjustment clips (ADR 0203): how one is made, where it lands, what refuses it.
import { describe, expect, it } from 'vitest'
import { freshActor, aRollId } from './pbt/harness'
import { root } from './fixtures/project'

type Actor = ReturnType<typeof freshActor>
const add = (a: Actor, args: Record<string, unknown>): string => {
  const r = a.command('add_color_layer', { tStartUs: 0, durationUs: 2_000_000, ...args })
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  return r.value as string
}
const place = (a: Actor, id: string) => {
  const tracks = root(a.snapshot()).tracks
  const at = tracks.findIndex((t) => t.layers.some((l) => l.id === id))
  return { at, top: tracks.length - 1, layer: tracks[at]!.layers.find((l) => l.id === id)! }
}

describe('adjustment clip', () => {
  it('lands above every clip, though a lower lane has room', () => {
    const a = freshActor()
    add(a, { tStartUs: 5_000_000 })
    add(a, { tStartUs: 5_000_000 })
    add(a, { tStartUs: 0 })
    const id = add(a, { tStartUs: 5_000_000, adjustment: true })
    const { at, top, layer } = place(a, id)
    expect(at).toBe(top)
    expect(layer.params).toMatchObject({ kind: 'Color', adjustment: true, color: { value: { a: 0 } } })
  })

  it('stays one through a split, and an ordinary colour clip is none', () => {
    const a = freshActor()
    const plain = add(a, {})
    const id = add(a, { adjustment: true })
    const r = a.command('split_layer_linked', { layerId: id, atTUs: 1_000_000 })
    expect(r.ok).toBe(true)
    const { at } = place(a, id)
    expect(root(a.snapshot()).tracks[at]!.layers.map((l) => (l.params as { adjustment?: true }).adjustment)).toEqual([true, true])
    expect(place(a, plain).layer.params).not.toHaveProperty('adjustment')
  })

  it('refuses a transition: it has no picture to hand over', () => {
    const a = freshActor()
    const trackId = aRollId(a)
    const from = add(a, { trackId })
    const to = add(a, { trackId, tStartUs: 2_000_000, adjustment: true })
    const r = a.command('add_transition', { fromLayerId: from, toLayerId: to, durationUs: 500_000, kind: 'Crossfade' })
    expect(r).toMatchObject({ ok: false, error: { error: 'TransitionUnsupportedLayerKind', layer: to } })
  })

  it('is placed by an agent with no colour to name', () => {
    const a = freshActor()
    const r = a.mcpCall('add_layers', JSON.stringify({ layers: [{ t_start_us: 0, t_end_us: 2_000_000, content: { kind: 'adjustment' } }] }))
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(root(a.snapshot()).tracks.flatMap((t) => t.layers).map((l) => l.params)).toMatchObject([{ kind: 'Color', adjustment: true }])
  })
})
