import { readFile, stat } from 'node:fs/promises'
import type { MotifFile } from './packageFiles'

/** A Motif package as an archive carries it. `lineage` is a claim the
 *  archive makes, never a reason to trust it; null when it makes none. */
export interface MotifArchive { files: MotifFile[]; lineage: string | null }

/** Packages to and from ZIP bytes, off the main thread; the native core's
 *  (`native/src/motif_zip.rs`), which owns what an archive may hold. */
export interface MotifZip {
  encode(id: string, files: readonly MotifFile[], lineage: string): Promise<Buffer>
  decode(bytes: Buffer): Promise<MotifArchive>
}

const MAX_BYTES = 256 * 1024 * 1024

export async function readMotifZip(zip: MotifZip, file: string): Promise<MotifArchive> {
  if ((await stat(file)).size > MAX_BYTES) throw new Error('Motif ZIP exceeds 256 MiB')
  return zip.decode(await readFile(file))
}
