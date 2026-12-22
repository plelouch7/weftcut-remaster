// Reverse playback, the host half (ADR 0201): find or render the media that
// plays the clips' source backwards, then point the clips at it in one commit.
import { CommandFailure } from './errors'
import { sourceIn, sourceOut } from '../../renderer/layerTiming'
import { approximateTime } from '../../renderer/timeMapping'
import { checkLayerEditable } from './mutations/helpers'
import { captureImportSession, type MediaImportDeps, type MediaImporter } from './mediaImport'
import type { MediaItem, Uuid } from './model'

export type ReverseDeps = MediaImportDeps & {
  compute: { reverseMedia?(mediaJson: string, srcInUs: number, srcOutUs: number): Promise<string> }
}

/** Which way round an already pooled item plays `media`'s `[from, to)`. */
function pooledReverse(pool: Record<Uuid, MediaItem>, media: MediaItem, from: number, to: number): { media: Uuid; origin_us: number } | null {
  const covers = (item: MediaItem | undefined, origin: number) =>
    item !== undefined && origin - to >= 0 && item.metadata.duration_us != null && origin - from <= item.metadata.duration_us
  const back = media.reversed_from
  if (back && covers(pool[back.media], back.origin_us)) return back
  for (const item of Object.values(pool)) {
    const r = item.reversed_from
    if (r?.media === media.id && covers(item, r.origin_us)) return { media: item.id, origin_us: r.origin_us }
  }
  return null
}

/** Reverse `layerIds`, which must all play one media item. Playing backwards
 *  twice returns to the original, without a render. */
export async function reverseLayers(layerIds: readonly Uuid[], deps: ReverseDeps, importer: Pick<MediaImporter, 'ensureImported'>): Promise<{ media_id: Uuid }> {
  const refuse = (detail: string): never => { throw new Error(JSON.stringify({ error: 'InvalidArgument', field: 'layer_ids', detail })) }
  const dispatch = (op: string, args: Record<string, unknown>) => {
    const r = deps.actor.dispatch(op, args)
    if (!r.ok) throw new Error(JSON.stringify(r.error))
  }
  const project = deps.actor.snapshot()
  let from = Infinity, to = -Infinity, id: Uuid | null = null
  for (const layerId of layerIds) {
    let layer
    try { layer = checkLayerEditable(project, layerId).layer }
    catch (e) { throw e instanceof CommandFailure ? new Error(JSON.stringify(e.err)) : e }
    const pa = layer.params
    if (pa.kind !== 'VideoClip' && pa.kind !== 'Audio') return refuse('Only video and audio clips play in reverse')
    if (id !== null && pa.media !== id) return refuse('The clips to reverse together must play the same media')
    id = pa.media
    from = Math.min(from, Math.floor(approximateTime(sourceIn(pa))))
    to = Math.max(to, Math.ceil(approximateTime(sourceOut(layer))))
  }
  const media = id === null ? undefined : project.media_pool[id]
  if (!media) return refuse('Select a video or audio clip whose media is in the project')
  // A window past its media plays silence (ADR 0038), which has no picture or
  // sample to mirror.
  if (from < 0 || (media.metadata.duration_us != null && to > media.metadata.duration_us))
    return refuse('This clip plays silence past its media; trim the silence away before reversing it')
  let target = pooledReverse(project.media_pool, media, from, to)
  if (!target) {
    if (!deps.compute.reverseMedia) throw new Error('reverse playback is not available in this build')
    const assertCurrent = captureImportSession(deps)
    const made = JSON.parse(await deps.compute.reverseMedia(JSON.stringify(media), from, to)) as { path: string; origin_us: number }
    assertCurrent()
    const { mediaId } = await importer.ensureImported(made.path)
    assertCurrent()
    target = { media: mediaId, origin_us: made.origin_us }
    dispatch('set_media_reversal', { media: mediaId, reversed_from: { media: media.id, origin_us: made.origin_us } })
  }
  dispatch('reverse_layers', { layers: layerIds, from: media.id, to: target.media, origin_us: target.origin_us })
  return { media_id: target.media }
}
