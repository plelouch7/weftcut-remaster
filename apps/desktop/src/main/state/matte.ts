// Matte files of the open project (ADR 0206): `apply_matte` checks one the
// renderer computed, keeps it in `Mattes/` and points a `remove_background`
// effect at it; `read_matte` hands it back.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { isMatteFileName, MATTE_MAX_BYTES, MATTES_DIR, parseMatte, type Matte } from '../../shared/effects/matte'
import { CommandFailure } from './errors'
import { captureImportSession, type MediaImportDeps } from './mediaImport'
import { checkLayerEditable } from './mutations/helpers'
import { storeProjectAsset } from './projectAsset'

export async function applyMatte(args: Record<string, unknown>, deps: Pick<MediaImportDeps, 'actor' | 'workspaceDir' | 'importGeneration'>): Promise<{ matte: string }> {
  const refuse = (field: string, detail: string): never => { throw new Error(JSON.stringify({ error: 'InvalidArgument', field, detail })) }
  const { layerId, effectId, data } = args
  if (typeof layerId !== 'string' || typeof effectId !== 'string') return refuse('layer_id', 'A layer and an effect are required')
  if (!(data instanceof Uint8Array) || data.length > MATTE_MAX_BYTES) return refuse('data', 'Not a matte')
  const dir = deps.workspaceDir()
  if (dir === null) return refuse('layer_id', 'No project folder is open to keep the matte in')
  let layer
  try { layer = checkLayerEditable(deps.actor.snapshot(), layerId).layer }
  catch (e) { throw e instanceof CommandFailure ? new Error(JSON.stringify(e.err)) : e }
  if (layer.effects.find((e) => e.id === effectId)?.kind !== 'remove_background') return refuse('effect_id', 'Not a background removal effect of this clip')
  let matte: Matte
  try { matte = parseMatte(data) } catch { return refuse('data', 'Not a matte') }
  if (layer.params.kind !== 'VideoClip' || layer.params.media !== matte.media) return refuse('layer_id', 'The clip no longer plays the video that was analysed')
  const assertCurrent = captureImportSession(deps)
  const name = await storeProjectAsset(dir, MATTES_DIR, `${createHash('sha256').update(data).digest('hex').slice(0, 16)}.matte`, data)
  assertCurrent()
  const r = deps.actor.dispatch('update_effect', { layer: layerId, effect: effectId, patch: { matte: name } })
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  return { matte: name }
}

/** A file of the project's `Mattes/`, or null when it has none by that name. */
export async function readMatte(dir: string | null, name: unknown): Promise<Uint8Array | null> {
  if (dir === null || !isMatteFileName(name)) return null
  try { return await readFile(path.join(dir, MATTES_DIR, name)) } catch { return null }
}
