// The desktop shell as the main-process code imports it (`#shell`): windows,
// dialogs, IPC and the system, over the Rust shell (shell.ts) and the pages'
// sockets (page-server.ts). Each part of the main process that moves to Rust
// stops needing its share of this file, and the file goes with the last one.
//
// It carries what WeftCut calls and no more. What the shell cannot do yet
// throws `notYet` or reports itself unsupported, so the caller's own failure
// path runs. README.md lists those.

import { fork as forkChild, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { WebSocket } from 'ws'
import { openHandoff, openTargetFromArgv } from '../main/fileAssociation/openTarget'
import { decode, encode } from './codec'
import { nativeImage, type NativeImage } from './images'
import { startPageServer, type PageAddresses, type SchemeHandler } from './page-server'
import type { ColorSpace, LooseEmitter, OffscreenSharedTexture, SharedTextureImported, WebFrameMain } from './types'
import { SHARED_HALF, SHARED_MIN, SharedLane } from './shared'
import { boot, onShellEvent, onShellGone, request, type ShellDisplay, type ShellRect, type ShellWindowState } from './shell'
import { SHELL_CAPTURE, SHELL_CAPTURE_STOP, SHELL_CONSOLE, SHELL_DRAG, SHELL_LOADED, SHELL_OPEN, type CaptureRequest, type HostMessage, type PageMessage, type PageShell } from './wire'

export type { NativeImage } from './images'
export type { ColorSpace, OffscreenSharedTexture, SharedTextureImported, WebFrameMain }
export type { App, IpcMain, MessagePortMain, Screen, ShellDisplay, ShellRect }

const Emitter = EventEmitter as unknown as new () => LooseEmitter

const notYet = (what: string): Error => new Error(`${what} is not available in the Tauri shell yet`)
const APP_ORIGIN = 'http://tauri.localhost'
const nodePath = process.execPath

// The main process reads these as its own: the app's executable, its command
// line and the folder of its bundled resources.
process.argv = [boot.exe, ...boot.argv]
Object.defineProperty(process, 'execPath', { value: boot.exe })
Object.defineProperty(process, 'resourcesPath', { value: boot.resources })

// A capture window shows its latest frame only: with several under way, all but
// the last would be missed and drawn again.
process.env.WEFTCUT_MOTIF_TUNING ??= 'framesInFlight=1'

class Preventable {
  defaultPrevented = false
  preventDefault(): void { this.defaultPrevented = true }
}

// --- Pages ------------------------------------------------------------------

const windows = new Map<string, BrowserWindow>()
const schemes = new Map<string, SchemeHandler>()
let nextId = 0
let nextPort = 0
let nextShared = 0
/** Ports handed to a page or a helper process, by the id that names them there. */
const handed = new Map<number, { port: MessagePortMain; holder: object }>()
function handOver(port: MessagePortMain, holder: object, post: (id: number, data: unknown) => void, closed: (id: number) => void): number {
  const id = ++nextPort
  handed.set(id, { port, holder })
  port.handOver(data => post(id, data), () => { if (handed.delete(id)) closed(id) })
  return id
}
/** The holder closed port `id`, or is gone with every port it had. */
function handedClosed(id: number): void {
  const port = handed.get(id)?.port
  handed.delete(id)
  port?.close()
}
function holderGone(holder: object): void {
  for (const [id, entry] of handed) if (entry.holder === holder) handedClosed(id)
}

export class WebContents extends Emitter {
  readonly id = ++nextId
  readonly mainFrame: WebFrameMain = {
    isDestroyed: () => this.isDestroyed(),
    send: (channel, ...args) => this.send(channel, ...args),
  }
  private socket: WebSocket | null = null
  private unsent: Uint8Array[] = []
  /** Null until the page has mapped it too, and for a page that needs none. */
  private lane: SharedLane | null = null
  private mapped: Promise<{ id: number; lane: SharedLane } | null> | null = null
  private url = ''
  constructor(private readonly win: BrowserWindow) { super() }

  /** The page's socket opened. A second one is another document in the same
   *  window: the first one's work ends as on any navigation. */
  connect(socket: WebSocket): void {
    if (this.socket) {
      holderGone(this)
      void request('screen.stop', { win: this.win.label }).catch(console.warn)
      this.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: this.url })
    }
    this.socket = socket
    this.lane = null
    this.mapped = null
    socket.binaryType = 'nodebuffer'
    for (const message of this.unsent) socket.send(message)
    this.unsent = []
    socket.on('message', (data: Buffer) => { if (this.socket === socket) this.receive(this.read(data)) })
    socket.on('error', error => console.warn('[shell] page socket', error))
  }

  private read(data: Buffer): PageMessage {
    const message = decode(data, this.lane) as PageMessage
    const taken = this.lane?.taken()
    if (taken) this.write(['taken', taken])
    return message
  }

  /** Has the shell give this page and this process memory of their own. The
   *  shell may refuse (an older WebView2): messages then carry every byte. */
  private share(): void {
    this.mapped ??= (async () => {
      try {
        const id = ++nextShared
        const size = 2 * SHARED_HALF
        const handle = await request<number>('window.share', { win: this.win.label, id, size, host: process.pid })
        const core = createRequire(import.meta.url)('@weftcut/core') as typeof import('@weftcut/core')
        const memory = core.mapSharedMemory(handle, size)
        // A view, not a copy, and not the Buffer itself, whose `slice` is a view.
        return { id, lane: SharedLane.over(new Uint8Array(memory.buffer, memory.byteOffset, memory.byteLength), 'host') }
      } catch (error) {
        console.warn('[shell] no shared memory with the page:', error)
        return null
      }
    })()
  }

  private async shared(id: number): Promise<void> {
    const { mapped } = this
    const memory = await mapped
    // Another document may have connected meanwhile.
    if (this.mapped !== mapped || memory?.id !== id) return
    this.lane = memory.lane
    this.write(['shared', id])
  }

  private receive(message: PageMessage): void {
    switch (message[0]) {
      case 'share': this.share(); return
      case 'shared': void this.shared(message[1]); return
      case 'taken': this.lane?.release(message[1]); return
      case 'invoke': void this.answer(message[1], message[2], message[3]); return
      case 'send': {
        const [, channel, args] = message
        if (this.shellMessage(channel, args)) return
        ipcMain.emit(channel, { sender: this, senderFrame: this.mainFrame, ports: [] }, ...args)
        return
      }
      case 'port': handed.get(message[1])?.port.postMessage(message[2]); return
      case 'port-closed': handedClosed(message[1])
    }
  }

  private shellMessage(channel: string, args: unknown[]): boolean {
    if (channel === SHELL_LOADED) {
      this.emit('did-finish-load')
      this.win.emit('ready-to-show')
    } else if (channel === SHELL_DRAG) {
      if (args[0] === 2 && this.win.isResizable()) this.win.isMaximized() ? this.win.unmaximize() : this.win.maximize()
      else this.win.command('drag')
    } else if (channel === SHELL_OPEN) void shell.openExternal(String(args[0])).catch(console.warn)
    else if (channel === SHELL_CAPTURE_STOP) void request('screen.stop', { win: this.win.label, capture: args[0] }).catch(console.warn)
    else if (channel === SHELL_CONSOLE) this.emit('console-message', { level: args[0], message: args[1], lineNumber: 0, sourceId: 'page' })
    else return false
    return true
  }

  private async answer(id: number, channel: string, args: unknown[]): Promise<void> {
    let reply: HostMessage
    try {
      const handler = ipcMain.handlers.get(channel)
      if (!handler) throw new Error(`No handler registered for '${channel}'`)
      reply = ['result', id, true, await handler({ sender: this, senderFrame: this.mainFrame }, ...args)]
    } catch (error) {
      // Callers strip exactly this prefix.
      reply = ['result', id, false, `Error invoking remote method '${channel}': ${String(error)}`]
    }
    try { this.write(reply) }
    catch (error) { this.write(['result', id, false, `Error invoking remote method '${channel}': ${String(error)}`]) }
  }

  private write(message: HostMessage): void {
    if (this.isDestroyed()) return
    const bytes = encode(message, this.lane)
    if (!this.lane && this.socket && bytes.byteLength >= SHARED_MIN) this.share()
    if (this.socket) this.socket.send(bytes)
    else this.unsent.push(bytes)
  }

  send(channel: string, ...args: unknown[]): void { this.write(['event', channel, args, []]) }
  postMessage(channel: string, message: unknown, transfer: MessagePortMain[] = []): void {
    const ids = transfer.map(port => handOver(port, this, (id, data) => this.write(['port', id, data]), id => this.write(['port-closed', id])))
    this.write(['event', channel, [message], ids])
  }
  navigated(url: string): void { this.url = url }
  destroyed(): void {
    holderGone(this)
    this.socket?.close()
    this.emit('destroyed')
  }
  isDestroyed(): boolean { return this.win.isDestroyed() }
  getURL(): string { return this.url }
  getType(): string { return 'window' }
  getOSProcessId(): number { return 0 }
  reload(): void { this.win.command('reload') }
  reloadIgnoringCache(): void { this.win.command('reload') }
  toggleDevTools(): void { this.win.command('devtools') }
  /** DevTools commands, which only a capture window takes. */
  readonly debugger = {
    attach(_version?: string): void {}, detach(): void {},
    sendCommand: (method: string, params: object = {}): Promise<unknown> => this.win.captureCommand(method, params),
  }
  /** Runs `code` in a capture window's page and returns what it settles to. */
  async executeJavaScript(code: string): Promise<unknown> {
    const { result, exceptionDetails: thrown } = await this.win.captureCommand('Runtime.evaluate', {
      expression: code, awaitPromise: true, returnByValue: true,
    }) as { result: { value?: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } } }
    if (thrown) throw new Error(thrown.exception?.description ?? thrown.text)
    return result.value
  }
  setFrameRate(_rate: number): void {}
  stopPainting(): void {}
  startPainting(): void { this.win.paint() }
  capturePage(): Promise<NativeImage> { return Promise.reject(notYet('A window picture')) }
  setZoomFactor(_factor: number): void {}
  setBackgroundThrottling(_on: boolean): void {}
}

/** One end of a channel. Handed over, it stands for the end a page or a helper
 *  process holds: what its peer sends goes there, and what comes from there is
 *  sent as from this end. */
class MessagePortMain extends Emitter {
  peer: MessagePortMain | null = null
  private away: { post(data: unknown): void; closed(): void } | null = null
  /** Messages for this end, until someone listens. */
  private waiting: unknown[] | null = []
  private open = true
  handOver(post: (data: unknown) => void, closed: () => void): void {
    this.away = { post, closed }
    this.start()
  }
  postMessage(data: unknown): void { if (this.open) this.peer?.receive(data) }
  private receive(data: unknown): void {
    if (this.waiting) this.waiting.push(data)
    else if (this.away) this.away.post(data)
    else queueMicrotask(() => { if (this.open) this.emit('message', { data, ports: [] }) })
  }
  start(): void {
    const waiting = this.waiting ?? []
    this.waiting = null
    for (const data of waiting) this.receive(data)
  }
  close(): void {
    if (!this.open) return
    this.open = false
    this.away?.closed()
    if (!this.peer?.open) return
    const { peer } = this
    if (peer.away) peer.close()
    else { peer.open = false; queueMicrotask(() => peer.emit('close')) }
  }
}
export class MessageChannelMain {
  readonly port1 = new MessagePortMain()
  readonly port2 = new MessagePortMain()
  constructor() { this.port1.peer = this.port2; this.port2.peer = this.port1 }
}

export interface IpcMainInvokeEvent { sender: WebContents; senderFrame: WebFrameMain | null }
export interface IpcMainEvent extends IpcMainInvokeEvent { ports: MessagePortMain[] }
// Each handler names the arguments its channel carries.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (event: IpcMainInvokeEvent, ...args: any[]) => unknown
class IpcMain extends Emitter {
  readonly handlers = new Map<string, Handler>()
  handle(channel: string, handler: Handler): void {
    if (this.handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`)
    this.handlers.set(channel, handler)
  }
  removeHandler(channel: string): void { this.handlers.delete(channel) }
}
export const ipcMain = new IpcMain().setMaxListeners(0) as IpcMain

// --- Windows ----------------------------------------------------------------

interface WindowOptions extends Partial<ShellRect> {
  minWidth?: number
  minHeight?: number
  title?: string
  frame?: boolean
  resizable?: boolean
  show?: boolean
  fullscreen?: boolean
  focusable?: boolean
  skipTaskbar?: boolean
  backgroundColor?: string
  webPreferences?: { offscreen?: boolean | object; preload?: string; additionalArguments?: string[]; backgroundThrottling?: boolean }
}

export class BrowserWindow extends Emitter {
  readonly id = ++nextId
  readonly label = `w${this.id}`
  readonly webContents = new WebContents(this)
  private state: ShellWindowState
  private normal: ShellRect
  private minimum: [number, number]
  private gone = false
  /** Both are part of how the window is made: callers set them before it loads. */
  private onTop = false
  private contentProtected = false
  /** Commands given before the window exists run once it does. */
  private ready: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: WindowOptions = {}) {
    super()
    // A webview's textures stay in its own process. The caller falls back to
    // bitmaps on this.
    if (typeof options.webPreferences?.offscreen === 'object') throw notYet('Texture capture')
    const area = screen.getPrimaryDisplay().workArea
    const width = options.width ?? 800
    const height = options.height ?? 600
    const rect = {
      x: options.x ?? Math.round(area.x + (area.width - width) / 2),
      y: options.y ?? Math.round(area.y + (area.height - height) / 2),
      width, height,
    }
    this.normal = rect
    this.minimum = [options.minWidth ?? 0, options.minHeight ?? 0]
    this.state = { ...rect, maximized: false, minimized: false, fullscreen: false, focused: false, visible: options.show !== false }
    windows.set(this.label, this)
    app.emit('web-contents-created', {}, this.webContents)
    app.emit('browser-window-created', {}, this)
  }

  command(cmd: string, args: Record<string, unknown> = {}): void {
    this.ready = this.ready.then(() => this.gone ? undefined : request(`window.${cmd}`, { win: this.label, ...args }))
      .catch(error => console.warn(`[shell] window ${cmd}:`, error))
  }

  /** The bundled page `file` names; only its name counts, the shell serves it. */
  async loadFile(file: string, extra: { search?: string; hash?: string } = {}): Promise<void> {
    const page = path.basename(file)
      + (extra.search ? `?${extra.search}` : '') + (extra.hash ? `#${extra.hash}` : '')
    this.webContents.navigated(`${APP_ORIGIN}/${page}`)
    const preload = this.options.webPreferences?.preload
    const addresses = await pages
    const shellForPage: PageShell = {
      ipc: addresses.ipc, media: boot.media, motif: addresses.motif,
      window: this.label, argv: [boot.exe, ...this.options.webPreferences?.additionalArguments ?? []],
    }
    const loaded = new Promise<void>(resolve => this.webContents.once('did-finish-load', () => resolve()))
    // LANDMINE: WebView2 runs an initialization script in every frame, a
    // Motif's own params page included. The guard keeps the addresses inside
    // this closure from any page but the app's.
    const script = preload
      ? `(() => { if (window.top !== window || location.origin !== ${JSON.stringify(APP_ORIGIN)}) return;
const __WEFTCUT_PAGE__ = ${JSON.stringify(shellForPage)};
${await fs.promises.readFile(path.join(import.meta.dirname, 'preload', path.basename(preload)), 'utf8')}
})();` : ''
    const { title, frame, resizable, show, fullscreen, focusable, skipTaskbar } = this.options
    this.ready = request('window.create', {
      win: this.label, page, script, title: title ?? app.getName(), frame: frame !== false, resizable: resizable !== false,
      show: show !== false, fullscreen: fullscreen === true, ...this.normal,
      minWidth: this.minimum[0], minHeight: this.minimum[1], maximized: this.state.maximized,
      focusable: focusable !== false, skipTaskbar: skipTaskbar === true, alwaysOnTop: this.onTop, contentProtected: this.contentProtected,
    })
    await this.ready
    await loaded
  }

  // --- As a capture window (src-tauri/src/capture.rs): a Motif, or a page of data ---

  private capture = false
  /** For a Motif, `motif://<id>/` and the origin the window has in its place. */
  private motif: { id: string; scheme: string; origin: string } | null = null
  private painting = false
  private paintAgain = false

  async loadURL(url: string): Promise<void> {
    const { protocol: scheme, hostname: id } = new URL(url)
    if (!['motif:', 'data:'].includes(scheme) || !this.options.webPreferences?.offscreen) throw notYet(`Loading ${scheme}`)
    if (scheme === 'motif:') this.motif = { id, scheme: `motif://${id}/`, origin: `${(await pages).motifOrigin(id)}/` }
    this.capture = true
    this.webContents.navigated(url)
    const { width, height } = this.normal
    // LANDMINE: the shell waits for a page's load, and WebView2 reports none for
    // a data URL. The document goes into an empty page instead.
    const address = this.motif ? url.replace(this.motif.scheme, this.motif.origin) : 'about:blank'
    this.ready = request('capture.create', { win: this.label, url: address, width, height })
    await this.ready
    if (this.motif) return
    const { frameTree } = await this.captureCommand('Page.getFrameTree', {}) as { frameTree: { frame: { id: string } } }
    await this.captureCommand('Page.setDocumentContent', { frameId: frameTree.frame.id, html: await (await fetch(url)).text() })
  }
  async captureCommand(method: string, params: object): Promise<unknown> {
    const motif = this.motif
    if (!this.capture) throw notYet('A DevTools command outside a capture window')
    // The page knows itself by its address here, and is asked by that name.
    const sent = motif && 'expression' in params && typeof params.expression === 'string' ? {
      ...params,
      expression: params.expression.replaceAll(motif.scheme, motif.origin)
        .replace(`__motifHostReady(${JSON.stringify(motif.id)})`, `__motifHostReady(${JSON.stringify(new URL(motif.origin).hostname)})`),
    } : params
    const result = await request('capture.command', { win: this.label, method, params: sent })
    // A capture window paints only when asked: each frame asks for its picture.
    if ('expression' in params && String(params.expression).startsWith('window.__motifRender(')) this.paint()
    return result
  }
  setContentSize(width: number, height: number): void {
    void request('capture.size', { win: this.label, width, height }).catch(error => console.warn('[shell] capture size:', error))
  }
  /** Takes one picture, and one more if asked meanwhile: the picture under way
   *  may show the frame before. */
  paint(): void {
    if (this.painting) { this.paintAgain = true; return }
    this.painting = true
    void (async () => {
      const { width, height, file } = await request<{ width: number; height: number; file: string }>('capture.picture', { win: this.label })
      const image: NativeImage = nativeImage.createFromBitmap(await fs.promises.readFile(file), { width, height })
      if (!this.gone) this.webContents.emit('paint', {}, null, image)
    })().catch(error => { if (!this.gone) console.warn('[shell] Motif picture:', error) }).finally(() => {
      this.painting = false
      if (this.paintAgain && !this.gone) { this.paintAgain = false; this.paint() }
    })
  }

  /** The shell's view of the window after something changed it. */
  update(next: ShellWindowState): void {
    const was = this.state
    this.state = next
    if (!next.maximized && !next.minimized && !next.fullscreen) this.normal = { x: next.x, y: next.y, width: next.width, height: next.height }
    if (was.width !== next.width || was.height !== next.height) this.emit('resize')
    if (was.x !== next.x || was.y !== next.y) this.emit('move')
    const flip = (key: 'maximized' | 'minimized' | 'fullscreen' | 'focused' | 'visible', on: string, off: string): void => {
      if (was[key] !== next[key]) this.emit(next[key] ? on : off)
    }
    flip('maximized', 'maximize', 'unmaximize')
    flip('minimized', 'minimize', 'restore')
    flip('fullscreen', 'enter-full-screen', 'leave-full-screen')
    flip('visible', 'show', 'hide')
    flip('focused', 'focus', 'blur')
  }

  close(): void {
    if (this.gone) return
    const event = new Preventable()
    this.emit('close', event)
    if (!event.defaultPrevented) this.destroy()
  }
  destroy(): void {
    if (this.gone) return
    void this.ready.then(() => request(this.capture ? 'capture.destroy' : 'window.destroy', { win: this.label })).catch(() => {})
    this.closed()
  }
  closed(): void {
    if (this.gone) return
    this.gone = true
    windows.delete(this.label)
    this.webContents.destroyed()
    this.emit('closed')
    if (windows.size === 0) app.emit('window-all-closed')
  }

  isDestroyed(): boolean { return this.gone }
  isMaximized(): boolean { return this.state.maximized }
  isMinimized(): boolean { return this.state.minimized }
  isFullScreen(): boolean { return this.state.fullscreen }
  isFocused(): boolean { return this.state.focused }
  isVisible(): boolean { return this.state.visible }
  isResizable(): boolean { return this.options.resizable !== false }
  getBounds(): ShellRect { const { x, y, width, height } = this.state; return { x, y, width, height } }
  getNormalBounds(): ShellRect { return { ...this.normal } }
  getMinimumSize(): [number, number] { return this.minimum }
  setMinimumSize(width: number, height: number): void { this.minimum = [width, height]; this.command('minimum', { width, height }) }
  setBounds(bounds: Partial<ShellRect>): void { this.command('bounds', { ...this.getBounds(), ...bounds }) }
  setAlwaysOnTop(on: boolean, _level?: string): void { this.onTop = on }
  setContentProtection(on: boolean): void { this.contentProtected = on }
  setTitle(title: string): void { this.command('title', { title }) }
  setFullScreen(on: boolean): void { this.command('fullscreen', { on }) }
  setProgressBar(progress: number, options?: { mode?: string }): void { this.command('progress', { progress, mode: options?.mode ?? 'normal' }) }
  maximize(): void {
    // Before the window exists the flag is part of how it is made.
    if (!this.webContents.getURL()) this.state = { ...this.state, maximized: true }
    else this.command('maximize')
  }
  unmaximize(): void { this.command('unmaximize') }
  minimize(): void { this.command('minimize') }
  restore(): void { this.command('restore') }
  show(): void { this.command('show') }
  /** Leaves the focus where it is only for a window made with `focusable: false`. */
  showInactive(): void { this.command('show') }
  hide(): void { this.command('hide') }
  focus(): void { this.command('focus') }
  center(): void { this.command('center') }

  static getAllWindows(): BrowserWindow[] { return [...windows.values()] }
  static getFocusedWindow(): BrowserWindow | null { return [...windows.values()].find(win => win.isFocused()) ?? null }
  static fromWebContents(contents: WebContents): BrowserWindow | null {
    return [...windows.values()].find(win => win.webContents === contents) ?? null
  }
}

// --- App --------------------------------------------------------------------

type Quit = 'running' | 'closing' | 'quitting'
class App extends Emitter {
  readonly isPackaged = boot.packaged
  readonly name = 'WeftCut'
  private quitState: Quit = 'running'
  readonly commandLine = {
    hasSwitch: (name: string): boolean => boot.argv.some(arg => arg === `--${name}` || arg.startsWith(`--${name}=`)),
    getSwitchValue: (name: string): string => boot.argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? '',
  }
  // The pages' server must be up before the first window.
  whenReady(): Promise<void> { return pages.then(() => {}) }
  getName(): string { return this.name }
  getVersion(): string { return boot.version }
  getLocale(): string { return this.commandLine.getSwitchValue('lang') || Intl.DateTimeFormat().resolvedOptions().locale }
  getAppPath(): string { return path.resolve(import.meta.dirname) }
  getPath(name: string): string {
    if (name === 'exe') return boot.exe
    if (name === 'temp') return os.tmpdir()
    if (name === 'home') return os.homedir()
    const found = boot.paths[name]
    if (!found) throw new Error(`Failed to get '${name}' path`)
    return found
  }
  /** The shell holds the lock before it starts this process. */
  requestSingleInstanceLock(_handoff?: unknown): boolean { return true }
  getGPUInfo(_level: string): Promise<unknown> { return Promise.reject(notYet('GPU information')) }
  getGPUFeatureStatus(): Record<string, string> { return {} }
  /** This process alone: the page's processes belong to the shell. */
  getAppMetrics(): { pid: number; type: string; cpu: { percentCPUUsage: number }; memory: { workingSetSize: number } }[] {
    const now = { cpu: process.cpuUsage(), at: performance.now() }
    const spent = (now.cpu.user + now.cpu.system - this.sampled.cpu.user - this.sampled.cpu.system) / 1000
    const percentCPUUsage = 100 * spent / Math.max(1, now.at - this.sampled.at) / os.cpus().length
    this.sampled = now
    return [{ pid: process.pid, type: 'Browser', cpu: { percentCPUUsage }, memory: { workingSetSize: process.memoryUsage.rss() / 1024 } }]
  }
  private sampled = { cpu: process.cpuUsage(), at: performance.now() }

  /** In order: `before-quit`, each window's `close`, `will-quit`,
   *  `quit`. Any of the first three may stop it. */
  quit(): void {
    if (this.quitState !== 'running') return
    this.quitState = 'closing'
    const before = new Preventable()
    this.emit('before-quit', before)
    if (before.defaultPrevented) { this.quitState = 'running'; return }
    for (const win of [...windows.values()]) win.close()
    if (windows.size > 0) { this.quitState = 'running'; return }
    const will = new Preventable()
    this.emit('will-quit', will)
    if (will.defaultPrevented) { this.quitState = 'running'; return }
    this.exit(0)
  }
  exit(code = 0): void {
    if (this.quitState === 'quitting') return
    this.quitState = 'quitting'
    this.emit('quit', {}, code)
    // The shell ends once this process has, so its exit is the last word.
    void request('exit', { code }).catch(() => {}).finally(() => process.exit(code))
    setTimeout(() => process.exit(code), 2_000)
  }
  relaunch(): void { void request('relaunch').catch(console.warn) }
}
export const app = new App().setMaxListeners(0) as App

const pages: Promise<PageAddresses> = startPageServer({
  origins: [APP_ORIGIN],
  handler: scheme => schemes.get(scheme),
  connected: (label, socket) => {
    const win = windows.get(label)
    if (win) win.webContents.connect(socket)
    else socket.close()
  },
})
onShellEvent(event => {
  if (event.event === 'second-instance') {
    app.emit('second-instance', {}, event.argv, event.cwd, openHandoff(openTargetFromArgv(event.argv, event.cwd)))
    return
  }
  const win = windows.get(event.win)
  if (event.event === 'state') win?.update(event.state)
  else if (event.event === 'close-requested') win?.close()
  else win?.closed()
})
// The shell is gone without having asked: save what an ordinary quit saves.
onShellGone(() => {
  setTimeout(() => process.exit(1), 10_000).unref()
  app.quit()
})

// --- The rest of the system -------------------------------------------------

class Screen extends Emitter {
  getAllDisplays(): ShellDisplay[] { return boot.displays }
  getPrimaryDisplay(): ShellDisplay { return boot.displays.find(display => display.primary) ?? boot.displays[0]! }
  getDisplayMatching(rect: ShellRect): ShellDisplay {
    const overlap = ({ bounds }: ShellDisplay): number =>
      Math.max(0, Math.min(rect.x + rect.width, bounds.x + bounds.width) - Math.max(rect.x, bounds.x))
      * Math.max(0, Math.min(rect.y + rect.height, bounds.y + bounds.height) - Math.max(rect.y, bounds.y))
    const best = [...boot.displays].sort((a, b) => overlap(b) - overlap(a))[0]
    return best && overlap(best) > 0 ? best : this.getPrimaryDisplay()
  }
  getDisplayNearestPoint({ x, y }: { x: number; y: number }): ShellDisplay { return this.getDisplayMatching({ x, y, width: 1, height: 1 }) }
  /** Where it was when the sources were last listed. */
  getCursorScreenPoint(): { x: number; y: number } { return this.cursor }
  /** `physical` is in pixels; a display's own bounds are in its scaled ones. */
  refresh(displays: ShellDisplay[], physical: { x: number; y: number }): void {
    boot.displays = displays
    for (const { bounds, scaleFactor } of displays) {
      const [x, y] = [physical.x / scaleFactor, physical.y / scaleFactor]
      if (x >= bounds.x && y >= bounds.y && x < bounds.x + bounds.width && y < bounds.y + bounds.height) this.cursor = { x, y }
    }
  }
  private cursor = { x: 0, y: 0 }
}
export const screen = new Screen()

interface MessageBox { type?: string; title?: string; message: string; detail?: string; buttons?: string[]; defaultId?: number; cancelId?: number }
interface FileDialog { title?: string; defaultPath?: string; filters?: { name: string; extensions: string[] }[]; properties?: string[] }
/** Callers pass `(options)` or `(window, options)`. */
const forWindow = <T extends object>(first: BrowserWindow | T, second?: T): T & { win?: string } =>
  first instanceof BrowserWindow ? { ...second!, win: first.label } : { ...first as T }
export const dialog = {
  async showMessageBox(first: BrowserWindow | MessageBox, second?: MessageBox): Promise<{ response: number; checkboxChecked: boolean }> {
    const options = forWindow<MessageBox>(first, second)
    const buttons = options.buttons?.length ? options.buttons : ['OK']
    const response = await request<number | null>('dialog.message', { ...options, buttons })
    return { response: response ?? options.cancelId ?? 0, checkboxChecked: false }
  },
  async showOpenDialog(first: BrowserWindow | FileDialog, second?: FileDialog): Promise<{ canceled: boolean; filePaths: string[] }> {
    const { properties = [], ...options } = forWindow<FileDialog>(first, second)
    const filePaths = await request<string[]>('dialog.open', {
      ...options, directory: properties.includes('openDirectory'), multiple: properties.includes('multiSelections'),
    })
    return { canceled: filePaths.length === 0, filePaths }
  },
  async showSaveDialog(first: BrowserWindow | FileDialog, second?: FileDialog): Promise<{ canceled: boolean; filePath: string }> {
    const filePath = await request<string | null>('dialog.save', { ...forWindow<FileDialog>(first, second) })
    return { canceled: filePath === null, filePath: filePath ?? '' }
  },
  /** Only the data-folder question asks synchronously, and nothing here can
   *  answer it without blocking the link: it gets its Cancel, which quits. */
  showMessageBoxSync(first: BrowserWindow | MessageBox, second?: MessageBox): number {
    const options = forWindow<MessageBox>(first, second)
    console.error(`[shell] unanswered question: ${options.message}\n${options.detail ?? ''}`)
    return options.cancelId ?? 0
  },
  showOpenDialogSync: (_options: FileDialog): string[] | undefined => undefined,
  showErrorBox(title: string, message: string): void { void request('dialog.message', { type: 'error', title, message, buttons: ['OK'] }) },
}

export const shell = {
  openExternal: (url: string): Promise<void> => {
    if (!/^(https?|mailto):/i.test(url)) return Promise.reject(new Error('Only web addresses open outside the app'))
    return request('shell.open', { target: url })
  },
  /** Answers a failure as text, never a rejection. */
  openPath: async (target: string): Promise<string> => {
    // The system's opener runs detached and tells nobody of a missing file.
    if (!fs.existsSync(target)) return `No such file or folder: ${target}`
    return request('shell.open', { target }).then(() => '', (error: Error) => error.message)
  },
  showItemInFolder: (target: string): void => { void request('shell.reveal', { target }).catch(console.warn) },
  trashItem: (target: string): Promise<void> => request('shell.trash', { target }),
}

export const protocol = {
  handle(scheme: string, handler: SchemeHandler): void { schemes.set(scheme, handler) },
}
export const net = { fetch: ((...args: Parameters<typeof fetch>) => fetch(...args)) as typeof fetch }

export class Notification {
  constructor(private readonly options: { title: string; body: string }) {}
  static isSupported(): boolean { return true }
  show(): void { void request('notify', { ...this.options }).catch(error => console.warn('[shell] notification:', error)) }
}
/** Loaded on first use: the addon is large, and most launches touch no key. */
const core = () => createRequire(import.meta.url)('@weftcut/core') as {
  protectSecret(bytes: Buffer): Buffer
  unprotectSecret(bytes: Buffer): Buffer
  holdShortcut(accelerator: string, pressed: () => void): boolean
  releaseShortcut(accelerator: string): void
}
/** Windows encrypts for the signed-in user (native/src/key_storage.rs). The
 *  others refuse, as a system without a keyring does; the app then says that
 *  keys cannot be saved. */
export const safeStorage = {
  isEncryptionAvailable: (): boolean => process.platform === 'win32',
  encryptString: (text: string): Buffer => core().protectSecret(Buffer.from(text, 'utf8')),
  decryptString: (bytes: Buffer): string => core().unprotectSecret(bytes).toString('utf8'),
}
/** Keys that work while any application is in front (native/src/hotkeys.rs). */
export const globalShortcut = {
  /** False when another application holds them. */
  register: (accelerator: string, run: () => void): boolean => core().holdShortcut(accelerator, run),
  unregister: (accelerator: string): void => core().releaseShortcut(accelerator),
}
export type GlobalShortcut = typeof globalShortcut
export interface DesktopCapturerSource { id: string; name: string; display_id: string; thumbnail: NativeImage; appIcon: NativeImage | null }
/** A display's picture comes only with a thumbnail size; windows have none. */
export const desktopCapturer = {
  async getSources({ types, thumbnailSize }: { types: ('screen' | 'window')[]; thumbnailSize: { width: number; height: number } }): Promise<DesktopCapturerSource[]> {
    const [listed, cursor] = await Promise.all([
      request<{ displays: ShellDisplay[]; windows: { id: number; name: string }[] }>('screen.sources'),
      request<{ x: number; y: number }>('screen.cursor'),
    ])
    screen.refresh(listed.displays, cursor)
    const sources: DesktopCapturerSource[] = []
    const none = nativeImage.createEmpty()
    if (types.includes('screen')) for (const { id } of listed.displays) {
      sources.push({ id: `screen:${id}:0`, name: `Screen ${id + 1}`, display_id: String(id), thumbnail: thumbnailSize.width > 0 ? await displayPicture(id) : none, appIcon: null })
    }
    if (types.includes('window')) for (const { id, name } of listed.windows) {
      sources.push({ id: `window:${id}:0`, name, display_id: '', thumbnail: none, appIcon: null })
    }
    return sources
  },
}
/** At the display's own resolution, whatever size was asked. */
async function displayPicture(display: number): Promise<NativeImage> {
  const { width, height, file } = await request<{ width: number; height: number; file: string }>('screen.shot', { display })
  const pixels = await fs.promises.readFile(file)
  await fs.promises.rm(file, { force: true })
  return nativeImage.createFromBitmap(pixels, { width, height })
}

type DisplayMediaHandler = (request: { frame: WebFrameMain | null; audioRequested: boolean }, callback: (streams: { video?: { id: string }; audio?: 'loopback' }) => void) => void
let displayMedia: DisplayMediaHandler | null = null
export const session = {
  defaultSession: { setDisplayMediaRequestHandler(handler: DisplayMediaHandler): void { displayMedia = handler } },
}
/** A page's `getDisplayMedia` (display-media.ts): false when it is refused. */
ipcMain.handle(SHELL_CAPTURE, async (event, { audio, ...wanted }: CaptureRequest): Promise<boolean> => {
  const win = BrowserWindow.fromWebContents(event.sender)
  const granted = await new Promise<Parameters<Parameters<DisplayMediaHandler>[1]>[0]>(resolve => {
    if (displayMedia) displayMedia({ frame: event.senderFrame, audioRequested: audio }, resolve)
    else resolve({})
  })
  if (!win || !granted.video) return false
  await request('screen.start', { ...wanted, win: win.label, source: granted.video.id, audio: granted.audio === 'loopback' })
  return true
})
export const systemPreferences = {
  getMediaAccessStatus: (_kind: string): string => 'granted', askForMediaAccess: (_kind: string): Promise<boolean> => Promise.resolve(true),
}
/** No texture crosses into a WebView2 page: every lane that needs one is off
 *  (native-decode.cjs, core.cjs), and one that is tried anyway fails here. */
export const sharedTexture = {
  importSharedTexture: (_options: { textureInfo: Record<string, unknown>; allReferencesReleased?: () => void }): SharedTextureImported => { throw notYet('A shared texture') },
  sendSharedTexture: (_options: { frame: WebFrameMain; importedSharedTexture: SharedTextureImported }, ..._args: unknown[]): Promise<void> => Promise.reject(notYet('A shared texture')),
}
export { nativeImage }

type ToChild = { message: unknown; ports: number[] } | { port: number; data: unknown } | { closed: number }
export type UtilityProcess = LooseEmitter & {
  /** Cleared when the process exits. */
  pid: number | undefined
  postMessage(message: unknown, transfer?: MessagePortMain[]): void
  kill(): boolean
}
/** A helper Node process; utility-port.mjs is its end. */
export const utilityProcess = {
  fork(file: string, args: string[] = [], options: { env?: NodeJS.ProcessEnv } = {}): UtilityProcess {
    const child: ChildProcess = forkChild(file, args, {
      execPath: nodePath, serialization: 'advanced', env: options.env ?? process.env, windowsHide: true,
      execArgv: ['--import', new URL('./utility-port.mjs', import.meta.url).href], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    const tell = (message: ToChild): void => { if (child.connected) child.send(message) }
    const handle = Object.assign(new Emitter(), {
      pid: child.pid,
      postMessage: (message: unknown, transfer: MessagePortMain[] = []) => tell({
        message, ports: transfer.map(port => handOver(port, child, (id, data) => tell({ port: id, data }), id => tell({ closed: id }))),
      }),
      kill: () => child.kill(),
    })
    child.on('spawn', () => handle.emit('spawn'))
    child.on('message', (from: ToChild) => {
      if ('message' in from) handle.emit('message', from.message)
      else if ('port' in from) handed.get(from.port)?.port.postMessage(from.data)
      else handedClosed(from.closed)
    })
    child.on('error', error => handle.emit('error', error))
    child.on('exit', code => {
      holderGone(child)
      handle.pid = undefined
      handle.emit('exit', code ?? 1)
    })
    return handle
  },
}
