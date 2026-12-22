// Which characters of a text are lit when, for the word-by-word (karaoke)
// highlight. Shared: main projects the spans into the view and compares
// playback with them, the renderer picks the lit one per frame.
// See docs/captions.md § Word highlight.

import type { CaptionTiming } from './captionTiming'

/** One word: `content.slice(from, to)`, lit from `start_us` after the layer's
 *  start until the next word's start. The last stays lit to the layer's end. */
export interface WordSpan { from: number; to: number; start_us: number }

/** Scripts written without spaces light one character at a time; everything
 *  else lights a run between spaces. */
const UNIT_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{2FA1F}]|[^\s\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{2FA1F}]+/gu

/** The spans of `content` over a layer of `durUs`. Transcribed times are used
 *  while they still describe the layer: its length is unchanged, and the words
 *  are either found in the text or as many as it now has (a corrected typo).
 *  Otherwise each word gets a share of the layer by its length. */
export function wordSpans(content: string, durUs: number, timing: CaptionTiming | null): WordSpan[] {
  const units = [...content.matchAll(UNIT_RE)].map((m) => ({ from: m.index, to: m.index + m[0].length }))
  const words = timing && timing.provenance !== 'none' && timing.duration_us === durUs ? timing.words : []
  if (words.length > 0) {
    const found = locate(content, words.map((w) => w.text.trim()))
    const placed = found ?? (units.length === words.length ? units : null)
    if (placed) return placed.map((r, i) => ({ ...r, start_us: words[i]!.start_us }))
  }
  const total = units.reduce((n, u) => n + (u.to - u.from), 0)
  let before = 0
  return units.map((u) => {
    const start_us = Math.round((durUs * before) / total)
    before += u.to - u.from
    return { ...u, start_us }
  })
}

/** Each word's place in `content`, in order; null when one is missing. */
function locate(content: string, words: readonly string[]): { from: number; to: number }[] | null {
  const out: { from: number; to: number }[] = []
  let at = 0
  for (const w of words) {
    const from = content.indexOf(w, at)
    if (from < 0) return null
    at = from + w.length
    out.push({ from, to: at })
  }
  return out
}

/** The lit span's index at `tUs` into the layer; -1 before the first word. */
export function litWord(spans: readonly WordSpan[], tUs: number): number {
  let lit = -1
  while (lit + 1 < spans.length && spans[lit + 1]!.start_us <= tUs) lit += 1
  return lit
}
