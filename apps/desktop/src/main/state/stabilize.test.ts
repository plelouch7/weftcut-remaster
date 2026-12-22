import { describe, expect, it, vi } from 'vitest'
import { createActor } from './actor'
import { seededGen } from './ids'
import { blankProject, rootComposition, type Layer } from './model'
import { applyAddLayer } from './mutations/add'
import { mediaItemTemplate, videoClipParams } from './mutations/media'
import { stabilizeLayer, type StabilizeDeps } from './stabilize'
import { contentAtUs } from '../../renderer/layerTiming'

/** A clip over [5 s, 11 s) of a 30 s source, and a renderer that writes the
 *  range with 2 s to spare at either end, as the native job does. */
function setup() {
  const gen = seededGen(), p = blankProject(gen, 'steady'), c = rootComposition(p), media = gen()
  p.media_pool[media] = mediaItemTemplate(media, 'Video', 30_000_000, true)
  const v = applyAddLayer(p, gen, c.tracks[0]!.id, videoClipParams(media, 5_000_000, 11_000_000), 0, 6_000_000)
  const actor = createActor({ initial: p, idGen: gen })
  const stabilizeMedia = vi.fn(async (_media: string, from: number, _to: number, smoothing: number) =>
    JSON.stringify({ path: `/p/Media/Stabilized/${smoothing}.mov`, origin_us: from - 2_000_001 }))
  const ensureImported = vi.fn(async () => {
    const mediaId = gen()
    actor.dispatch('add_media_item', { media: mediaItemTemplate(mediaId, 'Video', 10_033_333, true) })
    return { mediaId } as never
  })
  const deps = { actor, workspaceDir: () => '/p', compute: { stabilizeMedia } } as unknown as StabilizeDeps
  const layer = (): Layer => rootComposition(actor.snapshot()).tracks.flatMap(t => t.layers).find(l => l.id === v)!
  const item = () => actor.snapshot().media_pool[(layer().params as { media: string }).media]!
  return { actor, media, v, layer, item, stabilizeMedia, ensureImported, stabilize: (n: number) => stabilizeLayer(v, n, deps, { ensureImported }) }
}

describe('stabilize_layer', () => {
  it('plays the same instants from the steadied file, in one undo step', async () => {
    const s = setup()
    const before = s.layer()
    await s.stabilize(30)
    const from = s.item().stabilized_from!
    expect(from).toMatchObject({ media: s.media, smoothing: 30 })
    for (const t of [0, 1_000_000, 5_999_999])
      expect(contentAtUs(s.layer().params as never, t) + from.origin_us).toBe(5_000_000 + t)
    expect(s.actor.dispatch('undo', {}).ok).toBe(true)
    expect(s.layer()).toEqual(before)
  })

  it('measures another strength from the original, and goes back without a render', async () => {
    const s = setup()
    const before = s.layer()
    await s.stabilize(10)
    await s.stabilize(60)
    expect(s.item().stabilized_from).toMatchObject({ media: s.media, smoothing: 60 })
    expect(s.stabilizeMedia.mock.calls.map(([media, from, to]) => [JSON.parse(media).id, from, to]))
      .toEqual([[s.media, 5_000_000, 11_000_000], [s.media, 5_000_000, 11_000_000]])
    await s.stabilize(10)
    await s.stabilize(0)
    expect(s.layer()).toEqual(before)
    expect(s.stabilizeMedia).toHaveBeenCalledTimes(2)
  })

  it('keeps an anchored marker on its picture', async () => {
    const s = setup()
    const comp = rootComposition(s.actor.snapshot()).id
    expect(s.actor.dispatch('add_marker', { composition: comp, t_us: 1_000_000, label: 'hit', color: { r: 1, g: 0, b: 0, a: 1 } }).ok).toBe(true)
    expect(s.actor.dispatch('attach_marker', { marker: rootComposition(s.actor.snapshot()).markers[0]!.id, layer: s.v }).ok).toBe(true)
    await s.stabilize(30)
    expect(rootComposition(s.actor.snapshot()).markers[0]!.t_us).toBe(1_000_000)
  })

  it('refuses a clip edited past what was rendered, changing nothing', async () => {
    const s = setup()
    const imported = s.ensureImported.getMockImplementation()!
    s.ensureImported.mockImplementationOnce(async () => {
      expect(s.actor.dispatch('trim_layer', { layer: s.v, edge: 'out', new_t_us: 12_000_000, escape_link: true }).ok).toBe(true)
      return imported()
    })
    await expect(s.stabilize(30)).rejects.toThrow(/InvalidArgument/)
    expect(s.item().id).toBe(s.media)
  })
})
