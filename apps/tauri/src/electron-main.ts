// `electron` as the main-process code imports it, over the Rust shell
// (shell.ts) and the pages' sockets (page-server.ts). It is the seam of the
// migration: each part of the main process that moves to Rust stops needing its
// share of this file, and the file goes with the last one.
//
// It carries what WeftCut calls and no more. What the shell cannot do yet
// answers the way Electron does where the feature is missing, or throws
// `notYet`, so the caller's own failure path runs. README.md lists those.

import { fork as forkChild, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { WebSocket } from 'ws'
import { openHandoff, openTargetFromArgv } from '../../desktop/src/main/fileAssociation/openTarget'
import { decode, encode } from './codec'
import { nativeImage, type NativeImage } from './images'
import { startPageServer, type PageAddresses, type SchemeHandler } from './page-server'
import { boot, onShellEvent, onShellGone, request, type ShellDisplay, type ShellRect, type ShellWindowState } from './shell'
import { SHELL_CONSOLE, SHELL_DRAG, SHELL_LOADED, SHELL_OPEN, type HostMessage, type PageMessage, type PageShell } from './wire'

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

export class WebContents extends EventEmitter {
  readonly id = ++nextId
  readonly mainFrame = {}
  private socket: WebSocket | null = null
  private unsent: Uint8Array[] = []
  private url = ''
  constructor(private readonly win: BrowserWindow) { super() }

  /** The page's socket opened. A second one is another document in the same
   *  window: the first one's work ends as on any navigation. */
  connect(socket: WebSocket): void {
    if (this.socket) {
      holderGone(this)
      this.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: this.url })
    }
    this.socket = socket
    socket.binaryType = 'nodebuffer'
    for (const message of this.unsent) socket.send(message)
    this.unsent = []
    socket.on('message', (data: Buffer) => { if (this.socket === socket) this.receive(decode(data) as PageMessage) })
    socket.on('error', error => console.warn('[shell] page socket', error))
  }

  private receive(message: PageMessage): void {
    switch (message[0]) {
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
    else if (channel === SHELL_CONSOLE) this.emit('console-message', { level: args[0], message: args[1], lineNumber: 0, sourceId: 'page' })
    else return false
    return true
  }

  private async answer(id: number, channel: string, args: unknown[]): Promise<void> {
    let reply: HostMessage
    try {
      const handler = handlers.get(channel)
      if (!handler) throw new Error(`No handler registered for '${channel}'`)
      reply = ['result', id, true, await handler({ sender: this, senderFrame: this.mainFrame }, ...args)]
    } catch (error) {
      // Electron's own wording: callers strip exactly this prefix.
      reply = ['result', id, false, `Error invoking remote method '${channel}': ${String(error)}`]
    }
    try { this.write(reply) }
    catch (error) { this.write(['result', id, false, `Error invoking remote method '${channel}': ${String(error)}`]) }
  }

  private write(message: HostMessage): void {
    if (this.isDestroyed()) return
    const bytes = encode(message)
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
    attach(): void {}, detach(): void {},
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
  setFrameRate(): void {}
  stopPainting(): void {}
  startPainting(): void { this.win.paint() }
  capturePage(): Promise<never> { return Promise.reject(notYet('A window picture')) }
  setZoomFactor(): void {}
  setBackgroundThrottling(): void {}
  setWindowOpenHandler(): void {}
}

/** One end of a channel. Handed over, it stands for the end a page or a helper
 *  process holds: what its peer sends goes there, and what comes from there is
 *  sent as from this end. */
class MessagePortMain extends EventEmitter {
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

type Handler = (event: { sender: WebContents; senderFrame: object }, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
class IpcMain extends EventEmitter {
  handle(channel: string, handler: Handler): void {
    if (handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`)
    handlers.set(channel, handler)
  }
  removeHandler(channel: string): void { handlers.delete(channel) }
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
  webPreferences?: { offscreen?: boolean | object; preload?: string; additionalArguments?: string[] }
}

export class BrowserWindow extends EventEmitter {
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
      ipc: addresses.ipc, media: addresses.media, motif: addresses.motif,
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
    // Electron paints by itself after a frame; here each frame asks for its picture.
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
  setAlwaysOnTop(on: boolean): void { this.onTop = on }
  setContentProtection(on: boolean): void { this.contentProtected = on }
  setMenu(): void {}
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
class App extends EventEmitter {
  readonly isPackaged = boot.packaged
  readonly name = 'WeftCut'
  private quitState: Quit = 'running'
  readonly commandLine = {
    hasSwitch: (name: string): boolean => boot.argv.some(arg => arg === `--${name}` || arg.startsWith(`--${name}=`)),
    getSwitchValue: (name: string): string => boot.argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? '',
    appendSwitch: (): void => {},
  }
  // The pages' server must be up before the first window.
  whenReady(): Promise<void> { return pages.then(() => {}) }
  getName(): string { return this.name }
  getVersion(): string { return boot.version }
  getLocale(): string { return Intl.DateTimeFormat().resolvedOptions().locale }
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
  requestSingleInstanceLock(): boolean { return true }
  getGPUInfo(): Promise<never> { return Promise.reject(notYet('GPU information')) }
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
  setAppUserModelId(): void {}
  setToastActivatorCLSID(): void {}

  /** Electron's order: `before-quit`, each window's `close`, `will-quit`,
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

class Screen extends EventEmitter {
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
  getCursorScreenPoint(): { x: number; y: number } { return { x: 0, y: 0 } }
}
export const screen = new Screen()

interface MessageBox { type?: string; title?: string; message: string; detail?: string; buttons?: string[]; cancelId?: number }
interface FileDialog { title?: string; defaultPath?: string; filters?: { name: string; extensions: string[] }[]; properties?: string[] }
/** Electron takes `(options)` or `(window, options)`. */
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
  showOpenDialogSync(): undefined { return undefined },
  showErrorBox(title: string, message: string): void { void request('dialog.message', { type: 'error', title, message, buttons: ['OK'] }) },
}

export const shell = {
  openExternal: (url: string): Promise<void> => {
    if (!/^(https?|mailto):/i.test(url)) return Promise.reject(new Error('Only web addresses open outside the app'))
    return request('shell.open', { target: url })
  },
  /** Electron answers a failure as text, never a rejection. */
  openPath: (target: string): Promise<string> => request('shell.open', { target }).then(() => '', (error: Error) => error.message),
  showItemInFolder: (target: string): void => { void request('shell.reveal', { target }).catch(console.warn) },
  trashItem: (target: string): Promise<void> => request('shell.trash', { target }),
  readShortcutLink: (): never => { throw notYet('A shortcut link') },
  writeShortcutLink: (): boolean => false,
}

export const protocol = {
  registerSchemesAsPrivileged(): void {},
  handle(scheme: string, handler: SchemeHandler): void { schemes.set(scheme, handler) },
}
const inertSession = {
  protocol: { handle(): void {} },
  webRequest: { onBeforeRequest(): void {}, onHeadersReceived(): void {} },
  setPermissionRequestHandler(): void {},
  setPermissionCheckHandler(): void {},
  setDevicePermissionHandler(): void {},
  setDisplayMediaRequestHandler(): void {},
  on(): void {},
}
export const session = { defaultSession: inertSession, fromPartition: () => inertSession }
export const net = { fetch: ((...args: Parameters<typeof fetch>) => fetch(...args)) as typeof fetch }

/** `isSupported` is false, which every caller checks first. */
export class Notification {
  static isSupported(): boolean { return false }
  static handleActivation(): void {}
  show(): void {}
}
/** Refusing encryption is what a system without a keyring does; the app then
 *  says that cloud keys cannot be saved. */
export const safeStorage = {
  isEncryptionAvailable: (): boolean => false,
  encryptString: (): never => { throw notYet('Key storage') },
  decryptString: (): never => { throw notYet('Key storage') },
}
export const globalShortcut = {
  register: (): boolean => false, isRegistered: (): boolean => false, unregister(): void {}, unregisterAll(): void {},
}
export const desktopCapturer = { getSources: (): Promise<never> => Promise.reject(notYet('Screen recording')) }
export const systemPreferences = {
  getMediaAccessStatus: (): string => 'granted', askForMediaAccess: (): Promise<boolean> => Promise.resolve(true),
}
export const sharedTexture = {
  importSharedTexture: (): never => { throw notYet('A shared texture') },
  sendSharedTexture: (): Promise<never> => Promise.reject(notYet('A shared texture')),
}
export { nativeImage }
export const nativeTheme = { themeSource: 'dark' }
export const Menu = { setApplicationMenu(): void {}, buildFromTemplate: (template: unknown) => template }
export const autoUpdater = new EventEmitter()

type ToChild = { message: unknown; ports: number[] } | { port: number; data: unknown } | { closed: number }
/** A Node child in place of Electron's utility process; utility-port.mjs is
 *  its end. */
export const utilityProcess = {
  fork(file: string, args: string[] = [], options: { env?: NodeJS.ProcessEnv } = {}): EventEmitter & { pid?: number; postMessage(message: unknown, transfer?: MessagePortMain[]): void; kill(): boolean } {
    const child: ChildProcess = forkChild(file, args, {
      execPath: nodePath, serialization: 'advanced', env: options.env ?? process.env, windowsHide: true,
      execArgv: ['--import', new URL('./utility-port.mjs', import.meta.url).href], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    const tell = (message: ToChild): void => { if (child.connected) child.send(message) }
    const handle = Object.assign(new EventEmitter(), {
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
      handle.emit('exit', code ?? 1)
    })
    return handle
  },
}
