import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { HashFiles } from '../taste/packages'

/** Stands in for the native `hashPackageFiles` (`native/src/package_hash.rs`),
 *  with the same result. */
export const hashFiles: HashFiles = async (root, files) => {
  const hash = createHash('sha256')
  for (const rel of files) {
    const bytes = readFileSync(path.join(root, rel))
    hash.update(JSON.stringify([rel, bytes.length])).update(bytes)
  }
  return hash.digest('hex')
}
