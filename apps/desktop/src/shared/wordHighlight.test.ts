import { describe, expect, it } from 'vitest'
import type { CaptionTiming } from './captionTiming'
import { litWord, wordSpans } from './wordHighlight'

const timing = (text: string, words: [string, number, number][], duration_us = 2_000_000): CaptionTiming =>
  ({ version: 1, text, duration_us, provenance: 'exact', words: words.map(([t, start_us, end_us]) => ({ text: t, start_us, end_us })) })
const HELLO = timing('Hello big world', [['Hello', 100, 400], [' big', 500, 700], [' world', 900, 1200]])
const read = (content: string, dur: number, t: CaptionTiming | null) =>
  wordSpans(content, dur, t).map((s) => [content.slice(s.from, s.to), s.start_us])

describe('wordSpans', () => {
  it('lights transcribed words at their own times, across a re-wrap', () => {
    expect(read('Hello big\nworld', 2_000_000, HELLO)).toEqual([['Hello', 100], ['big', 500], ['world', 900]])
  })

  it('keeps the times when a correction leaves as many words', () => {
    expect(read('Hallo big world!', 2_000_000, HELLO)).toEqual([['Hallo', 100], ['big', 500], ['world!', 900]])
  })

  it('finds a repeated word once per occurrence', () => {
    expect(wordSpans('no no', 2_000_000, timing('no no', [['no', 0, 1], ['no', 5, 6]])).map((s) => s.from)).toEqual([0, 3])
  })

  it.each([
    ['no timing', null],
    ['a layer whose length changed', timing('a bbb', [['a', 7, 8], ['bbb', 9, 10]], 1_000)],
    ['a text with another number of words', HELLO],
  ])('shares the layer by word length with %s', (_name, t) => {
    expect(read('a bbb', 2_000_000, t)).toEqual([['a', 0], ['bbb', 500_000]])
  })

  it('lights text written without spaces one character at a time', () => {
    expect(read('你好 ok', 400, null).map(([w]) => w)).toEqual(['你', '好', 'ok'])
  })

  it('has nothing to light in blank text', () => {
    expect(wordSpans(' \n', 100, null)).toEqual([])
  })
})

describe('litWord', () => {
  it('lights nothing before the first word, then holds each until the next', () => {
    const spans = wordSpans('Hello big world', 2_000_000, HELLO)
    expect([0, 100, 499, 500, 1_999_999].map((t) => litWord(spans, t))).toEqual([-1, 0, 0, 1, 2])
  })
})
