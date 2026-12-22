// LUT files of the open project (ADR 0202): `apply_lut` checks a `.cube`,
// copies it into the project's `LUTs/` and points an effect at the copy;
// `read_lut` hands the renderer its text. Drawing is the renderer's
// (render/effects/lutStore.ts).
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { CubeError, isLutFileName, LUT_MAX_BYTES, LUTS_DIR, parseCube, type LutProblem } from '../../shared/effects/cube'
import { foldCase, portableFileName } from '../../shared/projectPath'
import { CommandFailure } from './errors'
import { McpArgError, mcpDef } from './mcp-commands'
import { effectRecord } from './mcp-results'
import { captureImportSession, type MediaImportDeps } from './mediaImport'
import { checkLayerEditable } from './mutations/helpers'
import type { Animated } from './model'

const refuse = (file: string, reason: LutProblem): never => {
  throw new Error(JSON.stringify({ error: 'LutRefused', path: file, reason }))
}

/** Reads `file` and checks it is a cube the renderer can draw. */
async function readCube(file: string): Promise<string> {
  let text: string
  try {
    const st = await stat(file)
    if (!st.isFile()) return refuse(file, 'unreadable')
    if (st.size > LUT_MAX_BYTES) return refuse(file, 'too_large')
    text = await readFile(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === undefined) throw e
    return refuse(file, 'unreadable')
  }
  try { parseCube(text) } catch (e) {
    if (e instanceof CubeError) return refuse(file, e.problem)
    throw e
  }
  return text
}

/** Copies the LUT into `LUTs/` under its own name plus its content's hash:
 *  the same file twice is one copy, and two files of one name stay apart. */
async function store(dir: string, file: string, text: string): Promise<string> {
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 8)
  const own = path.basename(file).replace(/\.cube$/i, '').replace(new RegExp(`-${hash}$`), '')
  const stem = portableFileName(own.replace(/^\.+/, '').slice(0, 80) || 'lut', () => false)
  const name = `${stem}-${hash}.cube`
  const folder = path.join(dir, LUTS_DIR)
  await mkdir(folder, { recursive: true })
  // The spelling on disk, so the project opens on a case-sensitive volume too.
  const held = (await readdir(folder)).find((n) => foldCase(n) === foldCase(name))
  if (held !== undefined) return held
  const target = path.join(folder, name)
  const part = `${target}.${process.pid}.tmp`
  try {
    await writeFile(part, text)
    await rename(part, target)
  } catch (e) {
    await rm(part, { force: true })
    throw e
  }
  return name
}

/** `apply_lut`: one commit that adds a `lut` effect, or points `effect_id` at
 *  another file. Answers the effect's record as JSON. */
export async function applyLut(raw: Record<string, unknown>, deps: Pick<MediaImportDeps, 'actor' | 'workspaceDir' | 'importGeneration'>): Promise<string> {
  const a = mcpDef('apply_lut').parseDedicated!(raw) as { layer: string; path: string; effect?: string; amount?: number }
  const dir = deps.workspaceDir()
  if (dir === null) throw new McpArgError('no project folder is open to keep the LUT in', 'path')
  let chain
  try { chain = checkLayerEditable(deps.actor.snapshot(), a.layer).layer.effects }
  catch (e) { throw e instanceof CommandFailure ? new Error(JSON.stringify(e.err)) : e }
  const kind = chain.find((e) => e.id === a.effect)?.kind
  if (kind !== undefined && kind !== 'lut') throw new McpArgError(`effect ${a.effect} is a '${kind}' effect, not a 'lut' — leave effect_id out to add one`, 'effect_id')
  const assertCurrent = captureImportSession(deps)
  const file = path.resolve(dir, a.path)
  const lut = await store(dir, file, await readCube(file))
  assertCurrent()
  const params: Record<string, Animated<number>> = a.amount === undefined ? {} : { amount: { mode: 'Static', value: a.amount } }
  const r = a.effect === undefined
    ? deps.actor.dispatch('add_effect', { layer: a.layer, kind: 'lut', params, lut })
    : deps.actor.dispatch('update_effect', { layer: a.layer, effect: a.effect, patch: { params, lut } })
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  return JSON.stringify(effectRecord(deps.actor.snapshot(), a.layer, a.effect ?? (r.value as string)))
}

/** The text of a file of the project's `LUTs/`, or null when it has none by
 *  that name. */
export async function readLut(dir: string | null, name: unknown): Promise<string | null> {
  if (dir === null || !isLutFileName(name)) return null
  try { return await readFile(path.join(dir, LUTS_DIR, name), 'utf8') } catch { return null }
}
