// Motion tracking, the host half (ADR 0205): the media a clip plays, handed to
// the native tracker. Reads the project and changes nothing.
import type { ActorHandle } from './actor'
import { eachLayer, type Uuid } from './model'

export interface TrackMotionArgs { layerId: Uuid; srcInUs: number; srcOutUs: number; atUs: number; region: { x: number; y: number; width: number; height: number } }

export async function trackMotion(a: TrackMotionArgs, deps: {
  actor: Pick<ActorHandle, 'snapshot'>
  compute: { trackMotion?(mediaJson: string, srcInUs: number, srcOutUs: number, atUs: number, regionJson: string): Promise<string> }
}): Promise<{ points: { t_us: number; x: number; y: number }[]; lost: boolean }> {
  const project = deps.actor.snapshot()
  const layer = [...eachLayer(project)].find((l) => l.layer.id === a.layerId)?.layer
  const media = layer?.params.kind === 'VideoClip' ? project.media_pool[layer.params.media] : undefined
  if (!media) throw new Error(JSON.stringify({ error: 'InvalidArgument', field: 'layer_id', detail: 'Only a video clip whose media is in the project can be tracked' }))
  if (!deps.compute.trackMotion) throw new Error('motion tracking is not available in this build')
  return JSON.parse(await deps.compute.trackMotion(JSON.stringify(media), a.srcInUs, a.srcOutUs, a.atUs, JSON.stringify(a.region)))
}
