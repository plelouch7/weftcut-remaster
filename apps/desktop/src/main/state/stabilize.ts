// Stabilization, the host half (ADR 0204): find or render the media that plays
// a clip's source steadied, then point the clip at it in one commit.
import { CommandFailure } from './errors'
import { sourceIn, sourceOut } from '../../renderer/layerTiming'
import { approximateTime } from '../../renderer/timeMapping'
import { checkLayerEditable } from './mutations/helpers'
import { captureImportSession, type MediaImportDeps, type MediaImporter } from './mediaImport'
import type { Uuid } from './model'

export type StabilizeDeps = MediaImportDeps & {
  compute: { stabilizeMedia?(mediaJson: string, srcInUs: number, srcOutUs: number, smoothing: number): Promise<string> }
}

/** Steady a video clip over `smoothing` frames either side of each picture;
 *  0 goes back to the original. Always measured from the original, so changing
 *  the strength never steadies a steadied file. */
export async function stabilizeLayer(layerId: Uuid, smoothing: number, deps: StabilizeDeps, importer: Pick<MediaImporter, 'ensureImported'>): Promise<{ media_id: Uuid }> {
  const refuse = (field: string, detail: string): never => { throw new Error(JSON.stringify({ error: 'InvalidArgument', field, detail })) }
  const dispatch = (op: string, args: Record<string, unknown>) => {
    const r = deps.actor.dispatch(op, args)
    if (!r.ok) throw new Error(JSON.stringify(r.error))
  }
  if (!Number.isInteger(smoothing) || smoothing < 0) return refuse('smoothing', 'Smoothing is a whole number of frames, 0 for none')
  const project = deps.actor.snapshot()
  let layer
  try { layer = checkLayerEditable(project, layerId).layer }
  catch (e) { throw e instanceof CommandFailure ? new Error(JSON.stringify(e.err)) : e }
  const pa = layer.params
  const current = pa.kind === 'VideoClip' ? project.media_pool[pa.media] : undefined
  if (pa.kind !== 'VideoClip' || !current) return refuse('layer_id', 'Only a video clip whose media is in the project can be stabilized')
  const steadied = current.stabilized_from
  if (smoothing === (steadied?.smoothing ?? 0)) return { media_id: current.id }
  const media = steadied ? project.media_pool[steadied.media] : current
  if (!media) return refuse('layer_id', 'The original of this stabilized clip is no longer in the project')
  const here = steadied?.origin_us ?? 0
  const point = (to: Uuid, origin: number) => {
    dispatch('repoint_layer_media', { layer: layerId, from: current.id, to, shift_us: here - origin })
    return { media_id: to }
  }
  if (smoothing === 0) return point(media.id, 0)

  const from = here + Math.floor(approximateTime(sourceIn(pa))), to = here + Math.ceil(approximateTime(sourceOut(layer)))
  // A window past its media plays nothing (ADR 0038): no picture to steady.
  if (from < 0 || (media.metadata.duration_us != null && to > media.metadata.duration_us))
    return refuse('layer_id', 'This clip runs past the end of its media; trim it before stabilizing it')
  for (const item of Object.values(project.media_pool)) {
    const s = item.stabilized_from
    if (s?.media === media.id && s.smoothing === smoothing && from >= s.origin_us
      && item.metadata.duration_us != null && to - s.origin_us <= item.metadata.duration_us) return point(item.id, s.origin_us)
  }
  if (!deps.compute.stabilizeMedia) throw new Error('stabilization is not available in this build')
  const assertCurrent = captureImportSession(deps)
  const made = JSON.parse(await deps.compute.stabilizeMedia(JSON.stringify(media), from, to, smoothing)) as { path: string; origin_us: number }
  assertCurrent()
  const { mediaId } = await importer.ensureImported(made.path)
  assertCurrent()
  dispatch('set_media_stabilization', { media: mediaId, stabilized_from: { media: media.id, origin_us: made.origin_us, smoothing } })
  return point(mediaId, made.origin_us)
}
