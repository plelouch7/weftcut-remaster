// The `.cube` 3D LUT format: parsing, limits and file names. Main validates an
// import with it (src/main/state/lut.ts); the renderer turns the same text into
// the texture the `lut` effect samples (render/effects/lutStore.ts).

/** Largest LUT_3D_SIZE accepted. The renderer lays a cube out as one
 *  size² × size texture, and 65² fits the 8192 px side every GPU backend has. */
export const LUT_MAX_SIZE = 65
/** Largest file read: a 65³ cube with nine decimals per value is under 10 MB. */
export const LUT_MAX_BYTES = 32 * 1024 * 1024
/** The project folder's LUT folder. */
export const LUTS_DIR = 'LUTs'

export interface CubeLut {
  size: number
  /** size³ RGB triplets, red changing fastest, then green, then blue. */
  data: Float32Array
  domainMin: [number, number, number]
  domainMax: [number, number, number]
}

/** Why a file is not a usable LUT. */
export type LutProblem = 'unreadable' | 'too_large' | 'not_cube' | 'one_dimensional' | 'size' | 'domain' | 'incomplete'

export class CubeError extends Error {
  constructor(readonly problem: LutProblem) {
    super(`not a usable .cube LUT: ${problem}`)
  }
}

/** Reads a 3D `.cube`. Unknown keywords are skipped, as other tools do; anything
 *  that would make the cube ambiguous throws a `CubeError`. */
export function parseCube(text: string): CubeLut {
  let size = 0
  let data: Float32Array | null = null
  let at = 0
  let oneDimensional = false
  const domainMin: CubeLut['domainMin'] = [0, 0, 0]
  const domainMax: CubeLut['domainMax'] = [1, 1, 1]
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const words = line.split(/\s+/)
    if (/^[A-Za-z]/.test(line)) {
      const numbers = words.slice(1).map(Number)
      switch (words[0]) {
        case 'LUT_1D_SIZE': oneDimensional = true; break
        case 'LUT_3D_SIZE':
          size = numbers[0]!
          if (data !== null) throw new CubeError('not_cube')
          if (!Number.isInteger(size) || size < 2 || size > LUT_MAX_SIZE) throw new CubeError('size')
          data = new Float32Array(size ** 3 * 3)
          break
        case 'DOMAIN_MIN': case 'DOMAIN_MAX': {
          if (numbers.length !== 3 || !numbers.every(Number.isFinite)) throw new CubeError('domain')
          const target = words[0] === 'DOMAIN_MIN' ? domainMin : domainMax
          numbers.forEach((n, i) => { target[i] = n })
          break
        }
        case 'LUT_3D_INPUT_RANGE':
          if (numbers.length !== 2 || !numbers.every(Number.isFinite)) throw new CubeError('domain')
          domainMin.fill(numbers[0]!)
          domainMax.fill(numbers[1]!)
          break
      }
      continue
    }
    if (oneDimensional) throw new CubeError('one_dimensional')
    if (data === null || words.length !== 3) throw new CubeError('not_cube')
    if (at >= data.length) throw new CubeError('incomplete')
    for (const word of words) {
      const value = Number(word)
      if (!Number.isFinite(value)) throw new CubeError('not_cube')
      data[at++] = value
    }
  }
  if (oneDimensional) throw new CubeError('one_dimensional')
  if (data === null) throw new CubeError('not_cube')
  if (at !== data.length) throw new CubeError('incomplete')
  if (domainMin.some((low, i) => !(domainMax[i]! > low))) throw new CubeError('domain')
  return { size, data, domainMin, domainMax }
}

/** Whether `name` can be a file of `LUTs/`. It comes from the project file and
 *  is joined to a folder path, so nothing that could leave the folder passes. */
export function isLutFileName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= 200 && /^[^\\/:*?"<>|\p{Cc}.][^\\/:*?"<>|\p{Cc}]*\.cube$/iu.test(name)
}

/** The name shown for a stored LUT: its file name without the content hash the
 *  import adds and without the extension. */
export function lutLabel(name: string): string {
  return name.replace(/\.cube$/i, '').replace(/-[0-9a-f]{8}$/, '')
}
