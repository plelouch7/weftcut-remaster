// The font face catalog as main reads it. Scanning, the record file, the font
// file reader and the bytes of one face are native/src/fonts/ (`FontCatalog`);
// this is the one adapter over it. Kept here: which directories count as the
// system's, and what depends on the bundled families or on the locale. Matching
// a request to a face is ../../shared/fonts/resolve.ts.

import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { isBundledFamily } from '../../shared/fonts/resolve.js'
import type { FontIndex } from '../../shared/fonts/types.js'
import type { Coverage } from './uses.js'

/** The addon's exports the catalog calls. */
export type NativeFonts = Pick<typeof import('@weftcut/core'), 'FontCatalog' | 'fontFileFamilies'>

const FONT_DIRS: Record<string, string[]> = {
  win32: [
    path.join(process.env['WINDIR'] ?? 'C:\\Windows', 'Fonts'),
    path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'Windows', 'Fonts'),
  ],
  darwin: [
    '/System/Library/Fonts',
    '/Library/Fonts',
    path.join(os.homedir(), 'Library/Fonts'),
  ],
  linux: [
    '/usr/share/fonts',
    '/usr/local/share/fonts',
    path.join(os.homedir(), '.fonts'),
    path.join(os.homedir(), '.local/share/fonts'),
  ],
}

/** The directories the system scan walks. In E2E builds only,
 *  `WEFTCUT_E2E_FONT_DIRS` (a `path.delimiter` list) replaces the platform
 *  directories, so a spec controls which fonts count as installed. A
 *  production build folds the flag to '0' (scripts/build-app.mjs). */
export function systemFontDirs(): string[] {
  const e2eDirs = process.env.WEFTCUT_E2E_BUILD === '1' ? process.env.WEFTCUT_E2E_FONT_DIRS : undefined
  if (e2eDirs) return e2eDirs.split(path.delimiter).filter(Boolean)
  return FONT_DIRS[process.platform] ?? []
}

export interface FontCatalogOptions {
  /** Directories the system scan walks; `systemFontDirs()` by default. */
  systemDirs?: string[]
  /** Keeps the system files' records across launches. */
  recordFile: string
  /** Names the code that derived the records (the app version): a record file
   *  of another generation is dropped, so a release that reads fonts
   *  differently reads every file once. */
  generation: string
}

/** One per app. */
export class FontCatalog {
  readonly #core: NativeFonts
  readonly #native: InstanceType<NativeFonts['FontCatalog']>
  #index: FontIndex | null = null
  #coverage = new Map<string, Coverage>()

  constructor(options: FontCatalogOptions, core: NativeFonts = createRequire(import.meta.url)('@weftcut/core') as NativeFonts) {
    this.#core = core
    this.#native = new core.FontCatalog(options.systemDirs ?? systemFontDirs(), options.recordFile, options.generation)
  }

  /** Scan the system font directories. One lazy scan: every caller shares it,
   *  and its result lasts until the app restarts. */
  scanSystem(): Promise<void> {
    return this.#native.scanSystem()
  }

  /** Point the project source at `dir` (the project's `Fonts/`), or at none.
   *  Drops the previous project's faces at once; `rescanProject` reads the
   *  new ones. */
  setProjectDir(dir: string | null): void {
    this.#native.setProjectDir(dir)
  }

  /** Re-read the project directory's top level. Resolves once a scan started
   *  after the call has landed, so no caller resumes on an index older than
   *  the folder at its call. The revision moves only when the set of faces or
   *  their files changed. */
  rescanProject(): Promise<void> {
    return this.#native.rescanProject()
  }

  /** The faces without paths, project faces first. One object per revision:
   *  a machine's hundreds of faces cross from the addon once, and callers ask
   *  on every capture and every taste read. */
  index(): FontIndex {
    if (this.#index?.revision !== this.#native.revision()) this.#index = this.#native.index()
    return this.#index as FontIndex
  }

  faceFile(sha256: string): { file: string; ttcIndex: number | null } | null {
    return this.#native.faceFile(sha256)
  }

  /** The face's bytes as a standalone font (a collection face is extracted).
   *  Null when the face is unknown, or its file is gone or no longer holds the
   *  bytes it was indexed with. */
  faceBytes(sha256: string): Promise<Buffer | null> {
    return this.#native.faceBytes(sha256)
  }

  /** The code points the face draws, read on first ask and kept for the
   *  session (a face key names fixed bytes). Null on the same terms as
   *  `faceBytes`, or when the face has no readable `cmap`. */
  async faceCoverage(sha256: string): Promise<Coverage | null> {
    const cached = this.#coverage.get(sha256)
    if (cached) return cached
    const ranges = await this.#native.faceCoverage(sha256)
    if (!ranges) return null
    const coverage = { ranges }
    this.#coverage.set(sha256, coverage)
    return coverage
  }

  /** Every family name in one font file, indexed or not; none when it cannot
   *  be read. */
  fileFamilies(file: string): Promise<string[]> {
    return this.#core.fontFileFamilies(file)
  }

  /** Each face's first family name (typographic when the font has one), over
   *  system and project faces, sorted; bundled families left out. */
  listFamilies(): string[] {
    const byKey = new Map<string, string>()
    for (const face of this.index().faces) {
      const family = face.families[0] as string
      const key = family.toLowerCase()
      if (!byKey.has(key) && !isBundledFamily(family)) byKey.set(key, family)
    }
    return [...byKey.values()].sort((a, b) => a.localeCompare(b))
  }
}
