import { deflateSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { encodeMatte, isMatteFileName, parseMatte } from './matte'

const frame = (ptsUs: number, value: number, n = 4) => ({ ptsUs, deflated: deflateSync(new Uint8Array(n).fill(value)) })
const bytes = () => encodeMatte('M', 2, 2, [frame(1_000, 10), frame(2_000, 20), frame(4_000, 40)])

describe('matte', () => {
  it('gives each time the nearest frame, and the ends outside the span', () => {
    const m = parseMatte(bytes())
    expect(m).toMatchObject({ media: 'M', width: 2, height: 2, firstUs: 1_000, lastUs: 4_000 })
    const shown = (us: number) => m.coverage(m.indexAt(us))[0]
    expect([-5, 1_000, 1_499, 1_600, 2_001, 2_900, 3_100, 9_000].map(shown)).toEqual([10, 10, 10, 20, 20, 20, 40, 40])
  })

  it('refuses a file that is cut, padded, foreign or out of order', () => {
    const good = bytes()
    const cases = [good.slice(0, 6), good.slice(0, -1), new Uint8Array([...good, 0]), new Uint8Array(64),
      encodeMatte('M', 2, 2, []), encodeMatte('M', 5_000, 2, [frame(0, 1)]), encodeMatte('M', 2, 2, [frame(5, 1), frame(5, 1)])]
    for (const c of cases) expect(() => parseMatte(c)).toThrow()
  })

  it('never inflates a frame past its picture', () => {
    const m = parseMatte(encodeMatte('M', 2, 2, [frame(0, 7, 1_000_000)]))
    let size = 0
    try { size = m.coverage(0).length } catch { /* refused outright */ }
    expect(size).toBeLessThanOrEqual(4)
  })

  it('takes only the names the app gives', () => {
    expect(isMatteFileName('0123456789abcdef.matte')).toBe(true)
    for (const n of ['../0123456789abcdef.matte', 'x.matte', '0123456789abcdef.cube', 3]) expect(isMatteFileName(n)).toBe(false)
  })
})
