// apps/desktop/src/main/state/mutations/freeze.ts
//
// Freeze frame (docs/features.md#freeze-frame): cut at a time, open room there
// on every track, and hold the picture shown at that time in the room.
import type { Animated, Layer, Project, Uuid } from '../model'
import type { IdGen } from '../ids'
import { CommandFailure } from '../errors'
import { frameGrid, snapOnGrid } from '../snap'
import { contentAt, writeLayerTiming } from '../../../renderer/layerTiming'
import { contentTiming, divideTime, exactTime, floorTime } from '../../../renderer/timeMapping'
import { resolveAnimated } from '../../../renderer/render/animated'
import { forEachAnimatedF64 } from './animated'
import { applyDurationAutofit, cloneLayer, insertSorted, locateLayerIn, requireLayer, requireSameComposition } from './helpers'
import { applySplitLinked, type SplitHalves } from './split'
import { applyShiftLayersFrom } from './shift'
import { refuseCutInsideTransition, transitionOverlaps } from './ripple'

/** What a freeze touched: each cut layer's halves, the held clips, everything
 *  that moved to make room, and the span the hold occupies. */
export interface FreezeFrameResult { cut: SplitHalves[]; holds: Uuid[]; moved: Uuid[]; t_start_us: number; t_end_us: number }

/** Freeze the VideoClips `ids` at `atTUsRaw` for `durationUs`. A linked member
 *  the time falls inside is cut too (unless `escapeLink`); a linked video holds
 *  its own picture, linked audio leaves silence. A layer that is not cut and
 *  spans the time stays put and plays on over the hold. */
export function applyFreezeFrame(p: Project, idGen: IdGen, ids: readonly Uuid[], atTUsRaw: number, durationUs: number, escapeLink: boolean): FreezeFrameResult {
  const c = requireSameComposition(p, ids) // InvalidArgument / LayerNotFound / CrossCompositionSet
  for (const id of ids) if (requireLayer(p, id).layer.params.kind !== 'VideoClip')
    throw new CommandFailure({ error: 'InvalidArgument', field: 'layer_id', detail: `layer ${id} is not a VideoClip, and only a video clip has a frame to freeze` })
  const grid = frameGrid(c.fps)
  const at = snapOnGrid(atTUsRaw, grid)
  if (snapOnGrid(at + durationUs, grid) <= at) throw new CommandFailure({ error: 'InvalidArgument', field: 'duration_us', detail: `${durationUs} µs is shorter than one frame` })

  const overlaps = transitionOverlaps(c)
  const cut = new Map<Uuid, SplitHalves>() // by left half, which keeps the layer's id
  for (const id of ids) {
    if (cut.has(id)) continue
    for (const halves of applySplitLinked(p, idGen, id, at, escapeLink, 'left', 'partition', 'through')) cut.set(halves.left, halves)
  }
  refuseCutInsideTransition(overlaps, new Set(cut.keys()), at)

  const { moved } = applyShiftLayersFrom(p, c.id, null, at, durationUs)
  const holds: Uuid[] = []
  let end = at
  for (const { right } of cut.values()) {
    const { layer, track } = locateLayerIn(c, right)!
    end = layer.t_start_us
    if (layer.params.kind !== 'VideoClip') continue
    const hold = holdOf(layer, idGen(), at, end)
    insertSorted(track, hold)
    holds.push(hold.id)
  }
  applyDurationAutofit(c)
  return { cut: [...cut.values()], holds, moved, t_start_us: at, t_end_us: end }
}

/** A still of the first picture of `after`, on `[start, end)`.
 *
 *  It is an ordinary clip at a rate that covers 1 µs of source over its whole
 *  length. The window starts on a whole microsecond because decoded frames are
 *  stamped in whole microseconds: no frame can begin inside it, so one picture
 *  shows throughout. */
function holdOf(after: Layer, id: Uuid, start: number, end: number): Layer {
  const hold = cloneLayer(after)
  const params = hold.params as Extract<Layer['params'], { kind: 'VideoClip' }>
  hold.id = id
  hold.t_start_us = start
  hold.t_end_us = end
  // Animation stops with the picture: each track keeps its value at the cut,
  // which is local time 0 of the half after it.
  const still = (a: Animated<number>): void => {
    if (a.mode !== 'Keyframed') return
    const value = resolveAnimated(a, 0, 0)
    for (const key of Object.keys(a)) delete (a as unknown as Record<string, unknown>)[key]
    Object.assign(a, { mode: 'Static', value })
  }
  forEachAnimatedF64(params, still)
  for (const effect of hold.effects) for (const track of Object.values(effect.params)) still(track)
  params.fade_in_us = 0
  params.fade_out_us = 0
  delete params.fade_phase
  // One µs late on the timeline, as `pictureAtUs` reads the clip being held.
  const src = floorTime(contentAt(params, exactTime(1)))
  writeLayerTiming(hold, contentTiming(exactTime(src), exactTime(src + 1), divideTime(exactTime(1), exactTime(end - start))))
  return hold
}
