// Test-only stand-in for the addon's font exports (native/src/fonts/): the
// same calls over real folders, where a font file is the JSON of its faces.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { FaceIndexEntry, FaceSource, FontIndex } from '../../../shared/fonts/types'
import type { NativeFonts } from '../catalog'

export interface FakeFace { family: string; weight?: number; italic?: boolean; /** The characters it draws. */ chars: string }

/** A font file of one face, or a collection of several. */
export function fakeFont(...faces: FakeFace[]): string {
  return JSON.stringify(faces)
}

type Entry = FaceIndexEntry & { file: string; face: FakeFace }

const readFont = (file: string): FakeFace[] => JSON.parse(fs.readFileSync(file, 'utf8')) as FakeFace[]
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

function entriesOf(dir: string, source: FaceSource): Entry[] {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter(name => !name.startsWith('.')).sort().flatMap(name => {
    const file = path.join(dir, name)
    const faces = readFont(file)
    return faces.map((face, i) => ({
      families: [face.family], weight: face.weight ?? 400, italic: face.italic ?? false, source,
      sha256: sha(`${fs.readFileSync(file, 'utf8')}#${i}`), size: fs.statSync(file).size,
      ttcIndex: faces.length > 1 ? i : null, file, face,
    }))
  })
}

class FakeCatalog {
  #system: Entry[] = []
  #project: Entry[] = []
  #projectDir: string | null = null
  #scanned = false
  #indexed = true
  #revision = 0

  constructor(private readonly systemDirs: string[]) {}

  async scanSystem(): Promise<void> {
    if (this.#scanned) return
    this.#system = this.systemDirs.flatMap(dir => entriesOf(dir, 'system'))
    this.#scanned = true
    this.#revision++
  }

  setProjectDir(dir: string | null = null): void {
    this.#projectDir = dir
    this.#project = []
    this.#indexed = dir === null
    this.#revision++
  }

  async rescanProject(): Promise<void> {
    this.#project = this.#projectDir === null ? [] : entriesOf(this.#projectDir, 'project')
    this.#indexed = true
    this.#revision++
  }

  revision(): number {
    return this.#revision
  }

  index() {
    const faces = [...this.#project, ...this.#system].map(({ file: _file, face: _face, ...entry }) => entry)
    return { revision: this.#revision, complete: this.#scanned && this.#indexed, faces } as FontIndex & ReturnType<InstanceType<NativeFonts['FontCatalog']>['index']>
  }

  #entry(sha256: string): Entry | undefined {
    return [...this.#project, ...this.#system].find(e => e.sha256 === sha256)
  }

  faceFile(sha256: string) {
    const entry = this.#entry(sha256)
    return entry ? { file: entry.file, ttcIndex: entry.ttcIndex } : null
  }

  async faceBytes(sha256: string): Promise<Buffer | null> {
    const entry = this.#entry(sha256)
    return entry ? Buffer.from(fakeFont(entry.face)) : null
  }

  async faceCoverage(sha256: string): Promise<Uint32Array | null> {
    const chars = this.#entry(sha256)?.face.chars
    return chars === undefined ? null : Uint32Array.from([...chars].map(c => c.codePointAt(0) as number).sort((a, b) => a - b).flatMap(c => [c, c]))
  }
}

export const fakeFonts: NativeFonts = {
  FontCatalog: FakeCatalog,
  fontFileFamilies: async (file: string) => readFont(file).map(face => face.family),
}
