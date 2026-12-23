// `getDisplayMedia` for a page. WebView2 has only its own source picker, so the
// shell captures (src-tauri/src/screen.rs) and this makes tracks of what comes:
// pictures through memory both sides see, sound inside messages.

import type { CaptureRequest } from './wire'

interface Picture { capture: number; slot: number; width: number; height: number }
interface Sound { capture: number; sound: string; rate: number; channels: number; age: number; now: number }
export type CaptureMessage = Picture | Sound | { capture: number; ended: string }

/** Chromium's track a page writes itself; absent from the DOM typings. */
declare class MediaStreamTrackGenerator<T> extends MediaStreamTrack {
  constructor(init: { kind: 'audio' | 'video' })
  readonly writable: WritableStream<T>
  // A class of its own to the type checker: a track, once made.
  readonly kind: string
}
interface SharedBufferEvent extends Event { additionalData: { capture?: number; size: number }; getBuffer(): ArrayBuffer }
interface Host {
  addEventListener(type: 'sharedbufferreceived', listener: (event: SharedBufferEvent) => void): void
  releaseBuffer(buffer: ArrayBuffer): void
}

/** Mirrors screen.rs. */
const FLAGS = 64

class Capture {
  private readonly video = new MediaStreamTrackGenerator<VideoFrame>({ kind: 'video' })
  private readonly audio: MediaStreamTrackGenerator<AudioData> | null
  private readonly pictures = this.video.writable.getWriter()
  private readonly sounds: WritableStreamDefaultWriter<AudioData> | null
  private buffer: { memory: ArrayBuffer; flags: Int32Array; size: number } | null = null
  /** From the shell's clock to `performance.now()`. The clock is the same with
   *  another zero, so the message that took least time to arrive says it best. */
  private offset = Infinity
  readonly stream: MediaStream

  constructor(audio: boolean, private readonly host: Host, private readonly stopped: () => void) {
    this.audio = audio ? new MediaStreamTrackGenerator<AudioData>({ kind: 'audio' }) : null
    this.sounds = this.audio?.writable.getWriter() ?? null
    const tracks: MediaStreamTrack[] = this.audio ? [this.video, this.audio] : [this.video]
    this.stream = new MediaStream(tracks)
    for (const track of tracks) {
      const stop = track.stop.bind(track)
      track.stop = () => {
        stop()
        if (tracks.every(each => each.readyState === 'ended')) this.stopped()
      }
    }
  }

  share({ additionalData, getBuffer }: { additionalData: { size: number }; getBuffer: () => ArrayBuffer }): void {
    this.release()
    const memory = getBuffer()
    this.buffer = { memory, flags: new Int32Array(memory, 0, FLAGS / 4), size: additionalData.size }
  }

  receive(message: CaptureMessage): void {
    if ('ended' in message) this.end()
    else if ('sound' in message) this.hear(message)
    else this.show(message)
  }

  private show({ slot, width, height }: Picture): void {
    if (!this.buffer) return
    const { memory, flags, size } = this.buffer
    try {
      // The frame copies its bytes, so the slot is free right after.
      const frame = new VideoFrame(new Uint8Array(memory, FLAGS + slot * size, width * height * 3 / 2), {
        format: 'NV12', codedWidth: width, codedHeight: height, timestamp: performance.now() * 1000,
        colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false },
      })
      this.pictures.write(frame).catch(() => frame.close())
    } finally {
      Atomics.store(flags, slot, 0)
    }
  }

  private hear({ sound, rate, channels, age, now }: Sound): void {
    this.offset = Math.min(this.offset, performance.now() - now)
    const data = Uint8Array.from(atob(sound), char => char.charCodeAt(0))
    const packet = new AudioData({
      format: 'f32', sampleRate: rate, numberOfChannels: channels, numberOfFrames: data.length / 4 / channels,
      timestamp: (now - age + this.offset) * 1000, data,
    })
    this.sounds?.write(packet).catch(() => packet.close())
  }

  /** The source is gone, or the shell ended the capture: so do the tracks. */
  end(): void {
    void this.pictures.close().catch(() => {})
    void this.sounds?.close().catch(() => {})
    this.release()
  }
  private release(): void {
    if (this.buffer) this.host.releaseBuffer(this.buffer.memory)
    this.buffer = null
  }
}

const largest = (value: ConstrainULong | undefined): number | undefined =>
  typeof value === 'number' ? value : value?.max ?? value?.exact ?? value?.ideal

/** Replaces the page's `getDisplayMedia`; returns what takes the shell's messages. */
export function installDisplayMedia(
  host: Host,
  start: (request: CaptureRequest) => Promise<boolean>,
  stop: (capture: number) => void,
): (message: CaptureMessage) => void {
  const captures = new Map<number, Capture>()
  let sequence = 0
  host.addEventListener('sharedbufferreceived', event => {
    // The memory messages go through (preload.ts) is not a capture's to release.
    if (event.additionalData.capture === undefined) return
    const capture = captures.get(event.additionalData.capture)
    if (capture) capture.share({ additionalData: event.additionalData, getBuffer: () => event.getBuffer() })
    else host.releaseBuffer(event.getBuffer())
  })
  navigator.mediaDevices.getDisplayMedia = async ({ video, audio }: DisplayMediaStreamOptions = {}) => {
    const id = ++sequence
    const wanted = typeof video === 'object' ? video : {}
    const capture = new Capture(!!audio, host, () => {
      if (captures.delete(id)) { capture.end(); stop(id) }
    })
    captures.set(id, capture)
    try {
      const granted = await start({ capture: id, maxHeight: largest(wanted.height) ?? null, fps: largest(wanted.frameRate) ?? 30, audio: !!audio })
      if (!granted) throw new DOMException('Permission denied', 'NotAllowedError')
    } catch (error) {
      captures.delete(id)
      capture.end()
      throw error
    }
    return capture.stream
  }
  return message => {
    captures.get(message.capture)?.receive(message)
    if ('ended' in message && captures.delete(message.capture)) stop(message.capture)
  }
}
