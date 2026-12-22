import type { ExactTime } from '../../../shared/timeMapping'
import { contentAt, sourceIn, sourceOut, splitExact, writeSourceWindow } from '../../../renderer/layerTiming'
import { addTime, compareTime, exactTime, subtractTime, ZERO_TIME } from '../../../renderer/timeMapping'
import { getAudioEffect } from '../../../shared/audioEffects/catalog'
import { CommandFailure } from '../errors'
import type { Project, Uuid } from '../model'
import { checkLayerEditable } from './helpers'
import { validate } from '../validate'

/** reverse_layers: point clips playing `from` at `to`, the same stretch written
 *  backwards, where source time `s` plays at `originUs - s` (ADR 0201). The
 *  clip keeps its length, its speed curve, its keyframes and its fades, all in
 *  timeline order; what names an instant of the source (an anchored marker, a
 *  noise sample) moves to where that instant now plays. */
export function applyReverseLayers(p: Project, ids: readonly Uuid[], from: Uuid, to: Uuid, originUs: number): void {
  const item = p.media_pool[to]
  if (!item) throw new CommandFailure({ error: 'MediaNotFound', media: to })
  for (const id of new Set(ids)) {
    const layer = checkLayerEditable(p, id).layer
    const pa = layer.params
    if ((pa.kind !== 'VideoClip' && pa.kind !== 'Audio') || pa.media !== from)
      throw new CommandFailure({ error: 'InvalidArgument', field: 'layer_ids', detail: `Clip ${id} changed while it was being reversed; reverse it again` })
    const start = sourceIn(pa), end = sourceOut(layer)
    // Rounded to the µs, a frame's start may read as the frame before it. One
    // µs in, the clip opens on the frame its old end showed last; the way back
    // takes the same µs off.
    const spare = item.metadata.duration_us == null ? exactTime(1)
      : subtractTime(exactTime(item.metadata.duration_us), subtractTime(exactTime(originUs), start))
    const nudge = compareTime(spare, exactTime(1)) < 0 ? spare : exactTime(1)
    const mirror = (t: ExactTime) => addTime(subtractTime(exactTime(originUs), t), nudge)
    if (compareTime(mirror(end), ZERO_TIME) < 0)
      throw new CommandFailure({ error: 'InvalidArgument', field: 'layer_ids', detail: `Clip ${id} plays past what was reversed; reverse it again` })
    for (const c of Object.values(p.compositions)) for (const m of c.markers) {
      if (m.anchor?.layer !== id) continue
      // A region's start is the mirror of its old end.
      const at = m.end_t_us === null ? addTime(exactTime(m.anchor.src_us), m.anchor.src_fraction ?? ZERO_TIME)
        : contentAt(pa, exactTime(m.end_t_us - layer.t_start_us))
      const src = splitExact(mirror(at))
      m.anchor.src_us = src.whole
      if (src.fraction.num) m.anchor.src_fraction = src.fraction; else delete m.anchor.src_fraction
    }
    for (const effect of layer.effects) {
      const region = getAudioEffect(effect.kind)?.region
      const a = region && effect.params[region.inKey], b = region && effect.params[region.outKey]
      if (a?.mode !== 'Static' || b?.mode !== 'Static') continue
      const span = b.value - a.value
      a.value = Math.max(0, originUs - b.value)
      b.value = a.value + span
    }
    writeSourceWindow(pa, mirror(end), mirror(start))
    pa.media = to
  }
  validate(p)
}
