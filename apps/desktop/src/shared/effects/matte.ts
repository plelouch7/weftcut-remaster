// The `.matte` format: who is in the picture, frame by frame, as the
// `remove_background` effect draws it (ADR 0206). The analysis writes one
// (src/renderer/matte), main checks and stores it (src/main/state/matte.ts), and
// the filter samples it (render/effects/matteStore.ts).
//
// Layout: "WCM1", the header's length as u32 LE, the header as JSON, then every
// frame's deflated 8-bit coverage in order.

import { inflateSync } from 'fflate'

/** The project folder's matte folder. */
export const MATTES_DIR = 'Mattes'
/** Hours of footage; a guard against a wrong file, not a working limit. */
export const MATTE_MAX_BYTES = 512 * 1024 * 1024
const MAX_SIDE = 1024
const MAGIC = 'WCM1'

interface Header {
  /** The pool item analysed: its times mean nothing on another one. */
  media: string
  width: number
  height: number
  /** Each frame's source time, rising. */
  pts_us: number[]
  /** Each frame's deflated size in bytes. */
  sizes: number[]
}

export interface MatteFrame { ptsUs: number; deflated: Uint8Array }

export interface Matte {
  media: string
  width: number
  height: number
  firstUs: number
  lastUs: number
  /** Index of the frame nearest a source time. */
  indexAt(us: number): number
  /** One frame's coverage, `width * height` bytes, top row first. */
  coverage(index: number): Uint8Array<ArrayBuffer>
}

export function encodeMatte(media: string, width: number, height: number, frames: readonly MatteFrame[]): Uint8Array<ArrayBuffer> {
  const header: Header = { media, width, height, pts_us: frames.map((f) => f.ptsUs), sizes: frames.map((f) => f.deflated.length) }
  const json = new TextEncoder().encode(JSON.stringify(header))
  const out = new Uint8Array(8 + json.length + header.sizes.reduce((a, b) => a + b, 0))
  out.set(new TextEncoder().encode(MAGIC))
  new DataView(out.buffer).setUint32(4, json.length, true)
  out.set(json, 8)
  let at = 8 + json.length
  for (const f of frames) { out.set(f.deflated, at); at += f.deflated.length }
  return out
}

/** Reads a matte. Throws on anything else: the file may come from a project
 *  someone else made. */
export function parseMatte(bytes: Uint8Array): Matte {
  const bad = (why: string): never => { throw new Error(`not a matte: ${why}`) }
  if (bytes.length < 8 || new TextDecoder().decode(bytes.subarray(0, 4)) !== MAGIC) return bad('no signature')
  const start = 8 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true)
  if (start > bytes.length) return bad('header cut short')
  const h = JSON.parse(new TextDecoder().decode(bytes.subarray(8, start))) as Partial<Header> | null
  const side = (n: unknown): n is number => Number.isInteger(n) && (n as number) > 0 && (n as number) <= MAX_SIDE
  const { media, width, height, pts_us: pts, sizes } = h ?? {}
  if (typeof media !== 'string' || !side(width) || !side(height)) return bad('header')
  if (!Array.isArray(pts) || !Array.isArray(sizes) || pts.length === 0 || pts.length !== sizes.length) return bad('frames')
  if (!pts.every((t, i) => Number.isFinite(t) && (i === 0 || t > pts[i - 1]!))) return bad('times')
  const offsets = [start]
  for (const n of sizes) {
    if (!Number.isInteger(n) || n <= 0) return bad('sizes')
    offsets.push(offsets.at(-1)! + n)
  }
  if (offsets.at(-1) !== bytes.length) return bad('length')
  return {
    media, width, height, firstUs: pts[0]!, lastUs: pts.at(-1)!,
    indexAt(us) {
      let lo = 0, hi = pts.length - 1
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (pts[mid]! < us) lo = mid + 1
        else hi = mid
      }
      return lo > 0 && us - pts[lo - 1]! <= pts[lo]! - us ? lo - 1 : lo
    },
    // `out` bounds what a crafted frame can inflate to.
    coverage: (i) => {
      const out = new Uint8Array(width * height)
      inflateSync(bytes.subarray(offsets[i], offsets[i + 1]), { out })
      return out
    },
  }
}

/** Whether `name` is a bare `.matte` file name, safe to join to `Mattes/`. */
export function isMatteFileName(name: unknown): name is string {
  return typeof name === 'string' && /^[0-9a-f]{16}\.matte$/.test(name)
}
