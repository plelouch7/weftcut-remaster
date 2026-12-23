// The shapes the main process and the pages' bridge pass to the shell or get
// from it, for the parts that have no class of their own in main.ts.
import type { EventEmitter } from 'node:events'
import type { NativeImage } from './images'

/** Node's emitter, whose listeners name their own argument types. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Listener = (...args: any[]) => void
export interface LooseEmitter extends Omit<EventEmitter, 'on' | 'once' | 'off' | 'addListener' | 'removeListener'> {
  on(event: string, listener: Listener): this
  once(event: string, listener: Listener): this
  off(event: string, listener: Listener): this
  addListener(event: string, listener: Listener): this
  removeListener(event: string, listener: Listener): this
}

/** The document a window shows. */
export interface WebFrameMain {
  readonly detached?: boolean
  isDestroyed(): boolean
  send(channel: string, ...args: unknown[]): void
}

export interface ColorSpace { primaries: string; transfer: string; matrix: string; range: string }
export interface SharedTextureImported {
  textureId: string
  /** A page's `VideoFrame`; the main process has no DOM types. */
  getVideoFrame(): unknown
  release(): void
  setReleaseSyncToken(token: unknown): void
}
export interface OffscreenSharedTexture {
  textureInfo: {
    pixelFormat: string
    codedSize: { width: number; height: number }
    handle: { ntHandle?: Buffer }
  }
  release(): void
}
/** What a capture window's `paint` carries. */
export interface PaintEvent { texture?: OffscreenSharedTexture; image?: NativeImage }
