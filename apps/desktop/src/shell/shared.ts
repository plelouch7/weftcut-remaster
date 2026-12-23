// The memory a page and the host share for large binary parts. The socket still
// carries every message, in order; a part of `SHARED_MIN` bytes or more is only
// named in it and lies here. A part that finds no room goes in the message.
//
// Each end writes one half and reads the other. A writer reuses the room of its
// oldest parts once the reader says it has `taken` them.

/** Below this a copy through the socket is as quick. */
export const SHARED_MIN = 256 * 1024
/** One direction: three 10-bit 4K frames. Only the part in use takes memory. */
export const SHARED_HALF = 96 * 1024 * 1024

const pad8 = (n: number): number => (n + 7) & ~7

export class SharedLane {
  /** The parts the reader has not taken, oldest first, and where the next goes. */
  private held: { start: number; end: number }[] = []
  private next = 0
  private read = 0
  private readonly out: Uint8Array
  private readonly into: Uint8Array
  constructor(out: Uint8Array, into: Uint8Array) {
    this.out = out
    this.into = into
  }

  /** The lane of one end over the whole of the memory. */
  static over(memory: Uint8Array, end: 'host' | 'page'): SharedLane {
    const half = memory.byteLength / 2
    const [down, up] = [memory.subarray(0, half), memory.subarray(half)]
    return end === 'host' ? new SharedLane(down, up) : new SharedLane(up, down)
  }

  /** Writes a part and returns where, or null when it must go in the message. */
  place(bytes: Uint8Array): number | null {
    const length = pad8(bytes.byteLength)
    if (bytes.byteLength < SHARED_MIN) return null
    const oldest = this.held[0]?.start
    let start: number
    if (oldest === undefined) start = 0
    else if (this.next > oldest) start = this.next + length <= this.out.byteLength ? this.next : 0
    else start = this.next
    // Up to the oldest part and never touching it: an end equal to its start
    // would read as an empty lane.
    const limit = oldest !== undefined && start <= oldest ? oldest - 1 : this.out.byteLength
    if (start + length > limit) return null
    this.out.set(bytes, start)
    this.next = start + length
    this.held.push({ start, end: this.next })
    return start
  }
  /** The reader has taken the `count` oldest parts. */
  release(count: number): void { this.held.splice(0, count) }

  /** A part the other end wrote, in a buffer of its own. */
  take(at: number, length: number): ArrayBuffer {
    this.read++
    const own = this.into.slice(at, at + length)
    if (own.byteLength !== length) throw new RangeError('Truncated shared part')
    return own.buffer as ArrayBuffer
  }
  /** How many parts were taken since the last call, to tell the other end. */
  taken(): number {
    const { read } = this
    this.read = 0
    return read
  }
}
