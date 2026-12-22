import { describe, expect, it } from 'vitest'
import { CubeError, isLutFileName, lutLabel, LUT_MAX_SIZE, parseCube } from './cube'

/** An identity cube of `n` points per axis, red fastest. */
const rows = (n: number) => Array.from({ length: n ** 3 }, (_, i) =>
  [i % n, Math.floor(i / n) % n, Math.floor(i / (n * n))].map((v) => (v / (n - 1)).toFixed(6)).join(' '))
const cube = (n: number, head: string[] = []) => ['TITLE "Test"', ...head, `LUT_3D_SIZE ${n}`, ...rows(n)].join('\n')
const problem = (text: string) => { try { parseCube(text) } catch (e) { return (e as CubeError).problem } return null }

describe('parseCube', () => {
  it('reads size, values in file order and the default domain', () => {
    const lut = parseCube(cube(2))
    expect(lut).toMatchObject({ size: 2, domainMin: [0, 0, 0], domainMax: [1, 1, 1] })
    expect([...lut.data.slice(0, 9)]).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0])
  })

  it('takes a BOM, CRLF, comments, unknown keywords, tabs and either domain spelling', () => {
    const text = '\uFEFF# made by a camera\r\n' + cube(2, ['LUT_IN_VIDEO_RANGE', 'DOMAIN_MIN -1 0 0', 'DOMAIN_MAX 2 1 1']).replace(/\n/g, '\r\n').replace(/ /g, '\t')
    expect(parseCube(text)).toMatchObject({ domainMin: [-1, 0, 0], domainMax: [2, 1, 1] })
    expect(parseCube(cube(2, ['LUT_3D_INPUT_RANGE 0 4']))).toMatchObject({ domainMin: [0, 0, 0], domainMax: [4, 4, 4] })
  })

  it('names what is wrong with a file it refuses', () => {
    expect(problem('hello')).toBe('not_cube')
    expect(problem('')).toBe('not_cube')
    expect(problem('\u0000\u0001binary')).toBe('not_cube')
    expect(problem('LUT_1D_SIZE 2\n0 0 0\n1 1 1')).toBe('one_dimensional')
    expect(problem('LUT_3D_SIZE 1\n0 0 0')).toBe('size')
    expect(problem(`LUT_3D_SIZE ${LUT_MAX_SIZE + 1}`)).toBe('size')
    expect(problem('LUT_3D_SIZE many')).toBe('size')
    expect(problem(cube(2).split('\n').slice(0, -1).join('\n'))).toBe('incomplete')
    expect(problem(`${cube(2)}\n0 0 0`)).toBe('incomplete')
    expect(problem(cube(2).replace('0.000000 1.000000', '0.000000 nan'))).toBe('not_cube')
    expect(problem(cube(2, ['DOMAIN_MIN 1 0 0']))).toBe('domain')
  })
})

describe('LUT file names', () => {
  it('refuses anything that could name a file outside the folder', () => {
    for (const name of ['../a.cube', 'a/b.cube', 'a\\b.cube', 'C:a.cube', '.cube', '.hidden.cube', 'a.png', 'a.cube\0', '', null, 7])
      expect(isLutFileName(name), String(name)).toBe(false)
    for (const name of ['teal-0a1b2c3d.cube', 'Été doux 2.CUBE', 'a.cube']) expect(isLutFileName(name), name).toBe(true)
  })

  it('shows a stored name without its hash', () => {
    expect(lutLabel('Teal Orange-0a1b2c3d.cube')).toBe('Teal Orange')
    expect(lutLabel('plain.cube')).toBe('plain')
  })
})
