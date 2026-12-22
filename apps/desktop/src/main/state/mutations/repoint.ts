import { sourceIn, sourceOut, splitExact, writeSourceWindow } from '../../../renderer/layerTiming'
import { addTime, compareTime, exactTime, ZERO_TIME } from '../../../renderer/timeMapping'
import { CommandFailure } from '../errors'
import type { Project, Uuid } from '../model'
import { checkLayerEditable } from './helpers'
import { validate } from '../validate'

/** repoint_layer_media: point a clip playing `from` at `to`, another recording
 *  of the same stretch where source time `s` plays at `s + shiftUs` (ADR 0204).
 *  Nothing moves on the timeline; an anchored marker keeps its picture. */
export function applyRepointLayerMedia(p: Project, id: Uuid, from: Uuid, to: Uuid, shiftUs: number): void {
  const item = p.media_pool[to]
  if (!item) throw new CommandFailure({ error: 'MediaNotFound', media: to })
  const layer = checkLayerEditable(p, id).layer
  const pa = layer.params
  const changed = () => new CommandFailure({ error: 'InvalidArgument', field: 'layer_id', detail: `Clip ${id} changed while its media was being written; try again` })
  if (pa.kind !== 'VideoClip' || pa.media !== from) throw changed()
  const shift = exactTime(shiftUs)
  const start = addTime(sourceIn(pa), shift), end = addTime(sourceOut(layer), shift)
  if (compareTime(start, ZERO_TIME) < 0
    || (item.metadata.duration_us != null && compareTime(end, exactTime(item.metadata.duration_us)) > 0)) throw changed()
  for (const c of Object.values(p.compositions)) for (const m of c.markers) {
    if (m.anchor?.layer !== id) continue
    const src = splitExact(addTime(addTime(exactTime(m.anchor.src_us), m.anchor.src_fraction ?? ZERO_TIME), shift))
    m.anchor.src_us = src.whole
    if (src.fraction.num) m.anchor.src_fraction = src.fraction; else delete m.anchor.src_fraction
  }
  writeSourceWindow(pa, start, end)
  pa.media = to
  validate(p)
}
