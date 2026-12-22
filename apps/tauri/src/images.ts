// The few `nativeImage` operations the main process uses, on 8-bit PNG files
// and premultiplied BGRA, which is what a bitmap holds in Electron too.

import { readFileSync } from 'node:fs'
import { crc32, deflateSync, inflateSync } from 'node:zlib'

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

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

  /** Each pixel is the mean of the source area it covers. Right for making a
   *  picture smaller, which is all the app does; larger repeats pixels. */
  resize({ width, height = Math.max(1, Math.round(this.height * width / this.width)) }: { width: number; height?: number }): NativeImage {
    const out = Buffer.allocUnsafe(width * height * 4)
    for (let y = 0; y < height; y++) {
      const top = Math.floor(y * this.height / height)
      const bottom = Math.max(top + 1, Math.floor((y + 1) * this.height / height))
      for (let x = 0; x < width; x++) {
        const left = Math.floor(x * this.width / width)
        const right = Math.max(left + 1, Math.floor((x + 1) * this.width / width))
        const sum = [0, 0, 0, 0]
        for (let sy = top; sy < bottom; sy++) for (let sx = left; sx < right; sx++) {
          const at = (sy * this.width + sx) * 4
          for (let c = 0; c < 4; c++) sum[c]! += this.bgra[at + c]!
        }
        for (let c = 0; c < 4; c++) out[(y * width + x) * 4 + c] = Math.round(sum[c]! / ((bottom - top) * (right - left)))
      }
    }
    return new NativeImage(out, width, height)
  }

  toPNG(): Buffer {
    const row = this.width * 4 + 1
    const raw = Buffer.alloc(row * this.height)
    for (let y = 0; y < this.height; y++) for (let x = 0; x < this.width; x++) {
      const from = (y * this.width + x) * 4, to = y * row + 1 + x * 4
      const alpha = this.bgra[from + 3]!
      for (let c = 0; c < 3; c++) raw[to + c] = alpha === 0 ? 0 : Math.min(255, Math.round(this.bgra[from + 2 - c]! * 255 / alpha))
      raw[to + 3] = alpha
    }
    const header = Buffer.alloc(13)
    header.writeUInt32BE(this.width, 0)
    header.writeUInt32BE(this.height, 4)
    header.set([8, 6, 0, 0, 0], 8)
    return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 3 })), chunk('IEND', Buffer.alloc(0))])
  }
  toJPEG(): never { throw new Error('JPEG encoding is not available in the Tauri shell yet') }
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), body.length + 4)
  return out
}

const EMPTY = new NativeImage(Buffer.alloc(0), 0, 0)

/** Empty for bytes it cannot read, as Electron answers. */
function createFromBuffer(png: Buffer): NativeImage {
  try { return decode(png) } catch { return EMPTY }
}

function decode(png: Buffer): NativeImage {
  if (!png.subarray(0, 8).equals(SIGNATURE)) return EMPTY
  let width = 0, height = 0, channels = 0
  const data: Buffer[] = []
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at)
    const type = png.toString('latin1', at + 4, at + 8)
    const body = png.subarray(at + 8, at + 8 + length)
    if (type === 'IHDR') {
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
      channels = body[9] === 6 ? 4 : body[9] === 2 ? 3 : 0
      if (!channels || body[8] !== 8 || body[12] !== 0) return EMPTY
    } else if (type === 'IDAT') data.push(body)
    at += length + 12
  }
  const raw = inflateSync(Buffer.concat(data))
  const stride = width * channels
  const out = Buffer.allocUnsafe(width * height * 4)
  if (raw.length < (stride + 1) * height) return EMPTY
  for (let y = 0; y < height; y++) {
    const line = y * (stride + 1) + 1
    const filter = raw[line - 1]!
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? raw[line + i - channels]! : 0
      const up = y > 0 ? raw[line + i - stride - 1]! : 0
      const corner = y > 0 && i >= channels ? raw[line + i - channels - stride - 1]! : 0
      const guess = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : paeth(left, up, corner)
      raw[line + i] = raw[line + i]! + guess
    }
    for (let x = 0; x < width; x++) {
      const from = line + x * channels, to = (y * width + x) * 4
      const alpha = channels === 4 ? raw[from + 3]! : 255
      for (let c = 0; c < 3; c++) out[to + c] = Math.round(raw[from + 2 - c]! * alpha / 255)
      out[to + 3] = alpha
    }
  }
  return new NativeImage(out, width, height)
}

function paeth(left: number, up: number, corner: number): number {
  const guess = left + up - corner
  const [a, b, c] = [Math.abs(guess - left), Math.abs(guess - up), Math.abs(guess - corner)]
  return a <= b && a <= c ? left : b <= c ? up : corner
}

export const nativeImage = {
  createEmpty: (): NativeImage => EMPTY,
  createFromBuffer,
  createFromPath: (file: string): NativeImage => createFromBuffer(readFileSync(file)),
  createFromBitmap: (bgra: Buffer, { width, height }: { width: number; height: number }): NativeImage => new NativeImage(bgra, width, height),
}
