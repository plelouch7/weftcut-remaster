// Files an effect draws with, kept in a folder of the project under a name that
// carries their content's hash (ADR 0202, ADR 0206).
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { foldCase } from '../../shared/projectPath'

/** Writes `data` as `folder/name` in the project, unless it is there. Answers
 *  the name as spelled on disk, so the project opens on a case-sensitive volume
 *  too. */
export async function storeProjectAsset(dir: string, folder: string, name: string, data: string | Uint8Array): Promise<string> {
  const at = path.join(dir, folder)
  await mkdir(at, { recursive: true })
  const held = (await readdir(at)).find((n) => foldCase(n) === foldCase(name))
  if (held !== undefined) return held
  const target = path.join(at, name)
  const part = `${target}.${process.pid}.tmp`
  try {
    await writeFile(part, data)
    await rename(part, target)
  } catch (e) {
    await rm(part, { force: true })
    throw e
  }
  return name
}
