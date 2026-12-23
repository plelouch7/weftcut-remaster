// The few `nativeImage` operations the main process uses, on PNG bytes and
// premultiplied BGRA, which is what the capture windows paint. The pixels are
// worked on in native/src/picture.rs.

import { createRequire } from 'node:module'

/** Loaded on first use: the addon is large, and most launches touch no picture. */
export const core = (): typeof import('@weftcut/core') => createRequire(import.meta.url)('@weftcut/core') as typeof import('@weftcut/core')

export class NativeImage {
  private readonly bgra: Buffer
  private readonly width: number
  private readonly height: number
  constructor(bgra: Buffer, width: number, height: number) {
    this.bgra = bgra
    this.width = width
    this.height = height
  }
  isEmpty(): boolean { return this.width === 0 }
  getSize(): { width: number; height: number } { return { width: this.width, height: this.height } }
  toBitmap(): Buffer { return this.bgra }

  crop({ x, y, width, height }: { x: number; y: number; width: number; height: number }): NativeImage {
    if (x === 0 && width === this.width) return new NativeImage(this.bgra.subarray(y * width * 4, (y + height) * width * 4), width, height)
    const out = Buffer.allocUnsafe(width * height * 4)
    for (let row = 0; row < height; row++) {
      const from = ((y + row) * this.width + x) * 4
      this.bgra.copy(out, row * width * 4, from, from + width * 4)
    }
    return new NativeImage(out, width, height)
  }

  resize({ width, height = Math.max(1, Math.round(this.height * width / this.width)) }: { width: number; height?: number }): NativeImage {
    return new NativeImage(core().resizeBgra(this.bgra, this.width, this.height, width, height), width, height)
  }

  toPNG(): Buffer { return core().pngFromBgra(this.bgra, this.width, this.height) }
}

const EMPTY = new NativeImage(Buffer.alloc(0), 0, 0)

export const nativeImage = {
  createEmpty: (): NativeImage => EMPTY,
  /** Empty for bytes it cannot read. */
  createFromBuffer: (png: Buffer): NativeImage => {
    const read = core().bgraFromPng(png)
    return read ? new NativeImage(read.bgra, read.width, read.height) : EMPTY
  },
  createFromBitmap: (bgra: Buffer, { width, height }: { width: number; height: number }): NativeImage => new NativeImage(bgra, width, height),
}
