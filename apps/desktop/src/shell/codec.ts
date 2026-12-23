// The wire format between the page and the host process: one message is JSON
// with its binary parts beside it, and it keeps what the shell's structured
// clone keeps (`undefined`, NaN, BigInt, Date, Map, Set, byte arrays), because
// both ends were written for that.
//
// Layout: u32 LE JSON length, the JSON, padding to 8, then every binary part,
// each padded to 8 so that a typed array can view it in place. A large part may
// lie in shared memory instead (shared.ts).

import type { SharedLane } from './shared'

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

const TAG = '$'
const VIEWS = {
  Uint8Array, Int8Array, Uint8ClampedArray, Uint16Array, Int16Array,
  Uint32Array, Int32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array,
} as const
type ViewName = keyof typeof VIEWS

const pad8 = (n: number): number => (n + 7) & ~7

export function encode(value: unknown, lane: SharedLane | null = null): Uint8Array<ArrayBuffer> {
  const found: { bytes: Uint8Array; part: { [key: string]: Json } }[] = []
  const binary = (type: string, bytes: Uint8Array): Json => {
    const part = { [TAG]: 'b', t: type, l: bytes.byteLength }
    found.push({ bytes, part })
    return part
  }
  const walk = (v: unknown): Json => {
    switch (typeof v) {
      case 'string': case 'boolean': return v
      case 'number': return Number.isFinite(v) && !Object.is(v, -0) ? v : { [TAG]: 'n', v: Object.is(v, -0) ? '-0' : String(v) }
      case 'undefined': return { [TAG]: 'u' }
      case 'bigint': return { [TAG]: 'i', v: String(v) }
      case 'function': case 'symbol': throw new TypeError('An object could not be cloned.')
    }
    if (v === null) return null
    if (Array.isArray(v)) return v.map(walk)
    if (ArrayBuffer.isView(v)) {
      const bytes = new Uint8Array(v.buffer as ArrayBuffer, v.byteOffset, v.byteLength)
      // Node's Buffer is a Uint8Array to structured clone too.
      const name = Object.prototype.toString.call(v).slice(8, -1)
      return binary(name === 'DataView' ? name : name in VIEWS ? name : 'Uint8Array', bytes)
    }
    if (v instanceof ArrayBuffer) return binary('ArrayBuffer', new Uint8Array(v))
    if (v instanceof Date) return { [TAG]: 'd', v: walk(v.getTime()) }
    if (v instanceof Map) return { [TAG]: 'm', v: [...v].map(([k, x]) => [walk(k), walk(x)]) }
    if (v instanceof Set) return { [TAG]: 's', v: [...v].map(walk) }
    if (v instanceof Error) return { [TAG]: 'e', n: v.name, m: v.message, s: v.stack ?? '' }
    const out: { [key: string]: Json } = {}
    for (const key of Object.keys(v as object)) out[key] = walk((v as Record<string, unknown>)[key])
    return TAG in out ? { [TAG]: 'o', v: out } : out
  }
  const wire = walk(value)
  const parts: Uint8Array[] = []
  let offset = 0
  // After the walk: a value it refuses must leave nothing in the lane.
  for (const { bytes, part } of found) {
    const shared = lane?.place(bytes) ?? null
    if (shared !== null) { part.s = shared; continue }
    part.o = offset
    parts.push(bytes)
    offset += pad8(bytes.byteLength)
  }
  const json = new TextEncoder().encode(JSON.stringify(wire))
  const start = pad8(4 + json.byteLength)
  const message = new Uint8Array(start + offset)
  new DataView(message.buffer).setUint32(0, json.byteLength, true)
  message.set(json, 4)
  let at = start
  for (const part of parts) {
    message.set(part, at)
    at += pad8(part.byteLength)
  }
  return message
}

export function decode(message: Uint8Array, lane: SharedLane | null = null): unknown {
  // Views need 8-byte alignment; a socket may deliver at any offset.
  const aligned = message.byteOffset % 8 === 0 ? message : message.slice()
  const buffer = aligned.buffer as ArrayBuffer
  const length = new DataView(buffer, aligned.byteOffset, 4).getUint32(0, true)
  const start = aligned.byteOffset + pad8(4 + length)
  const json = new TextDecoder().decode(aligned.subarray(4, 4 + length))
  const plain = (v: { [key: string]: Json }): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(v)) {
      // `__proto__` from the wire must stay a key, never set the prototype.
      Object.defineProperty(out, key, { value: walk(v[key]!), writable: true, enumerable: true, configurable: true })
    }
    return out
  }
  const walk = (v: Json): unknown => {
    if (v === null || typeof v !== 'object') return v
    if (Array.isArray(v)) return v.map(walk)
    switch (v[TAG]) {
      case undefined: return plain(v)
      case 'u': return undefined
      case 'n': return Number(v.v)
      case 'i': return BigInt(v.v as string)
      case 'd': return new Date(walk(v.v!) as number)
      case 'm': return new Map((v.v as [Json, Json][]).map(([k, x]) => [walk(k), walk(x)]))
      case 's': return new Set((v.v as Json[]).map(walk))
      case 'e': {
        const error = new Error(v.m as string)
        error.name = v.n as string
        error.stack = v.s as string
        return error
      }
      case 'o': return plain(v.v as { [key: string]: Json })
      case 'b': {
        const bytes = v.l as number
        if (v.s !== undefined && !lane) throw new Error('A shared part without the shared memory')
        const at = start + (v.o as number)
        // Its own buffer: the receiver may transfer or keep it.
        const own = v.s !== undefined ? lane!.take(v.s as number, bytes) : buffer.slice(at, at + bytes)
        if (own.byteLength !== bytes) throw new RangeError('Truncated binary part')
        if (v.t === 'ArrayBuffer') return own
        if (v.t === 'DataView') return new DataView(own)
        const View = VIEWS[v.t as ViewName] ?? Uint8Array
        return new (View as Uint8ArrayConstructor)(own)
      }
      default: throw new TypeError(`Unknown wire tag ${String(v[TAG])}`)
    }
  }
  return walk(JSON.parse(json) as Json)
}
