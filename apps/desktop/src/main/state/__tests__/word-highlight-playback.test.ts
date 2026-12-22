import { describe, expect, it } from 'vitest'
import { CAPTION_TIMING_KEY } from '../../../shared/captionTiming'
import type { Layer } from '../model'
import { textParamsDefault } from '../mutations/add'
import { playbackValues } from '../playbackComparison/values'
import { layerWordSpans } from '../summary'

const SECOND = 1_000_000
const caption = (starts: number[], lit = true): Layer => ({
  id: 'l', label: null, t_start_us: 0, t_end_us: 3 * SECOND, enabled: true, locked: false, effects: [],
  params: { ...textParamsDefault('one two three', { width: 100, height: 100 }), ...(lit ? { word_highlight: { r: 1, g: 2, b: 3, a: 255 } } : {}) },
  metadata: { [CAPTION_TIMING_KEY]: { version: 1, text: 'one two three', duration_us: 3 * SECOND, provenance: 'exact',
    words: ['one', 'two', 'three'].map((text, i) => ({ text, start_us: starts[i]!, end_us: starts[i]! + 1 })) } },
} as Layer)

describe('the word highlight in what plays', () => {
  it('times the words from the caption metadata, and only when switched on', () => {
    expect(layerWordSpans(caption([0, 5, 9]))!.map((s) => s.start_us)).toEqual([0, 5, 9])
    expect(layerWordSpans(caption([0, 5, 9], false))).toBeNull()
  })

  it('a moved word changes only the stretch that shows it', () => {
    const a = caption([0, SECOND, 2 * SECOND]), b = caption([0, SECOND, 2.5 * SECOND])
    expect(playbackValues(b, 0, SECOND)).toEqual(playbackValues(a, 0, SECOND))
    expect(playbackValues(b, 2 * SECOND, SECOND)).not.toEqual(playbackValues(a, 2 * SECOND, SECOND))
  })

  it('an unlit text plays the same whatever its word times', () => {
    expect(playbackValues(caption([0, 5, 9], false), 0, SECOND)).toEqual(playbackValues(caption([0, 6, 9], false), 0, SECOND))
  })
})
