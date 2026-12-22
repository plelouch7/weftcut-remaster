import { describe, expect, it, vi } from 'vitest'
import { createActor } from './actor'
import { seededGen } from './ids'
import { blankProject, rootComposition, type Layer } from './model'
import { applyAddLayer } from './mutations/add'
import { applyLinksCreate } from './mutations/links'
import { audioParams, mediaItemTemplate, videoClipParams } from './mutations/media'
import { reverseLayers, type ReverseDeps } from './reverse'
import { contentAtUs } from '../../renderer/layerTiming'

/** A linked A/V clip over [2 s, 8 s) of a 30 s source, and a renderer that
 *  writes the range with 2 s to spare at either end, as the native job does. */
function setup() {
  const gen = seededGen(), p = blankProject(gen, 'reverse'), c = rootComposition(p), media = gen()
  p.media_pool[media] = mediaItemTemplate(media, 'Video', 30_000_000, true)
  const v = applyAddLayer(p, gen, c.tracks[0]!.id, videoClipParams(media, 2_000_000, 8_000_000), 0, 6_000_000)
  const a = applyAddLayer(p, gen, c.tracks[1]!.id, audioParams(media, 2_000_000, 8_000_000), 0, 6_000_000)
  applyLinksCreate(p, gen, [v, a], false)
  const actor = createActor({ initial: p, idGen: gen })
  const made = gen()
  const reverseMedia = vi.fn(async (_media: string, from: number, to: number) =>
    JSON.stringify({ path: '/p/Media/Reversed/x.mov', origin_us: to + 2_000_000, from }))
  const ensureImported = vi.fn(async () => {
    actor.dispatch('add_media_item', { media: mediaItemTemplate(made, 'Video', 10_000_000, true) })
    return { mediaId: made } as never
  })
  const deps = { actor, workspaceDir: () => '/p', compute: { reverseMedia } } as unknown as ReverseDeps
  const layer = (id: string): Layer => rootComposition(actor.snapshot()).tracks.flatMap(t => t.layers).find(l => l.id === id)!
  const reverse = (ids: string[]) => reverseLayers(ids, deps, { ensureImported })
  const mediaOf = (id: string) => (layer(id).params as { media: string }).media
  return { actor, media, made, v, a, layer, mediaOf, reverse, reverseMedia, ensureImported }
}

describe('reverse_layers', () => {
  it('points the linked pair at the reversed file, mirrored, in one undo step', async () => {
    const s = setup()
    const before = s.layer(s.v)
    await s.reverse([s.v, s.a])
    for (const id of [s.v, s.a]) {
      const l = s.layer(id)
      expect(s.mediaOf(id)).toBe(s.made)
      expect([l.t_start_us, l.t_end_us]).toEqual([before.t_start_us, before.t_end_us])
      // What plays at t is what played at (length - t): source = origin - content.
      for (const t of [0, 1_000_000, 5_999_999])
        expect(Math.abs(10_000_000 - contentAtUs(l.params as never, t) - (8_000_000 - t))).toBeLessThanOrEqual(1)
    }
    expect(s.actor.dispatch('project_undo', {}).ok).toBe(true)
    expect(s.layer(s.v)).toEqual(before)
  })

  it('goes back to the original without rendering, and reuses the file the next time', async () => {
    const s = setup()
    const before = s.layer(s.v)
    await s.reverse([s.v, s.a])
    await s.reverse([s.v, s.a])
    expect(s.layer(s.v)).toEqual(before)
    await s.reverse([s.v])
    expect(s.mediaOf(s.v)).toBe(s.made)
    expect(s.mediaOf(s.a)).toBe(s.media)
    expect(s.reverseMedia).toHaveBeenCalledTimes(1)
  })

  it('keeps a speed curve in timeline order', async () => {
    const s = setup()
    s.actor.dispatch('retime_layers', { layers: [s.v, s.a], target: { kind: 'Curve', points: [{ at: 0, speed: 1 }, { at: 1, speed: 3 }] } })
    const before = s.layer(s.v)
    await s.reverse([s.v, s.a])
    const after = s.layer(s.v)
    expect((after.params as { time_map?: unknown }).time_map).toEqual((before.params as { time_map?: unknown }).time_map)
    expect(after.t_end_us).toBe(before.t_end_us)
  })

  it('moves an anchored marker to where its picture now plays', async () => {
    const s = setup()
    const comp = rootComposition(s.actor.snapshot()).id
    const added = s.actor.dispatch('add_marker', { composition: comp, t_us: 1_000_000, label: 'hit', color: { r: 1, g: 0, b: 0, a: 1 } })
    if (!added.ok) throw new Error(JSON.stringify(added.error))
    const marker = rootComposition(s.actor.snapshot()).markers[0]!
    expect(s.actor.dispatch('attach_marker', { marker: marker.id, layer: s.v }).ok).toBe(true)
    await s.reverse([s.v, s.a])
    expect(rootComposition(s.actor.snapshot()).markers[0]!.t_us).toBe(5_000_000)
  })

  it('refuses a clip edited past what was rendered, changing nothing', async () => {
    const s = setup()
    s.ensureImported.mockImplementationOnce(async () => {
      s.actor.dispatch('add_media_item', { media: mediaItemTemplate(s.made, 'Video', 10_000_000, true) })
      expect(s.actor.dispatch('trim_layer', { layer: s.v, edge: 'out', new_t_us: 12_000_000, escape_link: true }).ok).toBe(true)
      return { mediaId: s.made } as never
    })
    await expect(s.reverse([s.v])).rejects.toThrow(/InvalidArgument/)
    expect(s.mediaOf(s.v)).toBe(s.media)
  })
})
