// Launches the built app for the E2E suite and the scripts that drive it. The
// windows are reached through WebView2's DevTools port, the host process through
// Node's inspector, which only a debug build under WEFTCUT_E2E opens
// (src-tauri/src/link.rs).

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { WebSocket, WebSocketServer } from 'ws'

/** @typedef {typeof import('../../src/shell/main')} Shell */
/** @typedef {import('@playwright/test').Page} Page */

/** The app `npm run build:e2e` makes. */
export const APP_EXE = fileURLToPath(new URL('../../src-tauri/target/debug/WeftCut.exe', import.meta.url))

/** The core addon that app loads. A test that wraps one of its functions needs
 *  this copy: `native/index.js` is another module. */
export const CORE_ADDON = path.join(path.dirname(APP_EXE), 'resources/host/node_modules/@weftcut/core/index.js')

const LAUNCH_MS = 60_000

/** A window behind another still draws and keeps its timers. */
const AWAKE = ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling']

/** @param {string | undefined} [switches] Chromium switches for the webview.
 *  @param {Record<string, string | undefined>} [extra] */
export const appEnv = (switches = '', extra = {}) => /** @type {NodeJS.ProcessEnv} */ ({
  ...process.env,
  WEFTCUT_E2E: '1',
  // The elevated-run notice is a modal dialog.
  WEFTCUT_SUPPRESS_ELEVATION_NOTICE: '1',
  ...extra,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: ['--remote-debugging-port=0', ...AWAKE, switches].join(' '),
})

/** Node's inspector on the host process. */
class Host {
  #socket
  #id = 0
  /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>} */
  #waiting = new Map()

  /** @param {WebSocket} socket */
  constructor(socket) {
    this.#socket = socket
    socket.addEventListener('message', ({ data }) => {
      const { id, method, result, error } = JSON.parse(String(data))
      // LANDMINE: Node does not exit while an inspector is attached.
      if (method === 'Runtime.executionContextDestroyed') { socket.close(); return }
      const waiting = this.#waiting.get(id)
      this.#waiting.delete(id)
      if (error) waiting?.reject(new Error(error.message))
      else waiting?.resolve(result)
    })
    socket.addEventListener('close', () => {
      for (const { reject } of this.#waiting.values()) reject(new Error('The host process has ended'))
      this.#waiting.clear()
    })
  }

  /** @param {string} address */
  static async connect(address) {
    const socket = new WebSocket(address)
    await once(socket, 'open')
    const host = new Host(socket)
    await host.send('Runtime.enable', {})
    return host
  }

  /** @param {string} method @param {object} params @returns {Promise<any>} */
  async send(method, params) {
    if (this.#socket.readyState !== WebSocket.OPEN) throw new Error('The host process has ended')
    const id = ++this.#id
    const reply = new Promise((resolve, reject) => this.#waiting.set(id, { resolve, reject }))
    this.#socket.send(JSON.stringify({ id, method, params }))
    const { result, exceptionDetails } = /** @type {any} */ (await reply)
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result
  }

  close() { this.#socket.close() }
}

/** A webview starts on a blank page. @param {Page} page */
async function loaded(page) {
  await page.waitForURL(url => url.protocol !== 'about:', { waitUntil: 'commit' })
  return page
}

const source = (/** @type {unknown} */ value) => value === undefined ? 'undefined' : JSON.stringify(value)
/** What a callback answers crosses as JSON; an answer that has none, such as an
 *  emitter handed back by `on`, counts as no answer. */
const AS_JSON = 'value => { try { return JSON.stringify({ value }) } catch { return "{}" } }'

/** Something kept in the host process. @template T */
export class Handle {
  /** @param {Host} host @param {string} objectId */
  constructor(host, objectId) { this.host = host; this.objectId = objectId }

  /** @template R, [A=undefined]
   *  @param {(value: T, arg: A) => R | Promise<R>} run @param {A} [arg] @returns {Promise<R>} */
  async evaluate(run, arg) {
    const { value } = await this.host.send('Runtime.callFunctionOn', {
      objectId: this.objectId, awaitPromise: true, returnByValue: true,
      functionDeclaration: `async function () { return (${AS_JSON})(await (${run})(this, ${source(arg)})) }`,
    })
    return JSON.parse(value).value
  }
}

/** One running app. */
/** The address of a relay to `target` on which `Network.enable` does nothing.
 *
 * LANDMINE: Playwright enables the domain on every page, and Chromium then
 * copies each WebSocket frame into a DevTools event as base64. The pages' IPC
 * is a WebSocket that carries whole pictures, so an export or a Motif read
 * buried every answer of the page for half a minute, and read as a hung page.
 * @param {string} target */
async function withoutNetworkEvents(target) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 0, perMessageDeflate: false })
  await once(server, 'listening')
  server.once('connection', client => {
    server.close()
    const browser = new WebSocket(target, { maxPayload: 0, perMessageDeflate: false })
    /** @type {string[] | null} */
    let waiting = []
    client.on('message', data => {
      const text = String(data)
      if (text.includes('"Network.enable"')) {
        const { id, method, sessionId } = JSON.parse(text)
        if (method === 'Network.enable') { client.send(JSON.stringify({ id, sessionId, result: {} })); return }
      }
      if (waiting) waiting.push(text)
      else browser.send(text)
    })
    browser.on('open', () => { for (const text of waiting ?? []) browser.send(text); waiting = null })
    browser.on('message', data => client.send(String(data)))
    browser.on('close', () => client.close())
    browser.on('error', () => client.close())
    client.on('close', () => browser.close())
    client.on('error', () => browser.close())
  })
  return `ws://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`
}

export class App {
  /** @type {import('node:child_process').ChildProcess} */ #child
  /** @type {import('@playwright/test').Browser} */ #browser
  /** @type {Host} */ #host
  /** @type {import('@playwright/test').CDPSession | undefined} */ #devtools
  /** @type {Map<number, { cpuTime: number, at: number }>} */ #sampled = new Map()
  /** The host process's log. */
  logFile

  /** @param {import('node:child_process').ChildProcess} child
   *  @param {import('@playwright/test').Browser} browser @param {Host} host @param {string} logFile */
  constructor(child, browser, host, logFile) {
    this.#child = child
    this.#browser = browser
    this.#host = host
    this.logFile = logFile
  }

  /** `spawned` hears of the process before anything can fail.
   *  @param {{ userDataDir: string, appArgs?: readonly string[], switches?: readonly string[], env?: Record<string, string | undefined>,
   *    exe?: string, spawned?: (child: import('node:child_process').ChildProcess) => void, network?: boolean }} options
   *  `network`: the test listens to `page.on('request')` and its kin, silent otherwise (withoutNetworkEvents). */
  static async launch({ userDataDir, appArgs = [], switches = [], env = {}, exe = APP_EXE, spawned, network = false }) {
    const logFile = path.join(userDataDir, 'host.log')
    const portFile = path.join(userDataDir, 'webview', 'EBWebView', 'DevToolsActivePort')
    // Both hold the addresses of the last run on this profile.
    for (const file of [logFile, portFile]) fs.rmSync(file, { force: true })
    const child = spawn(exe, [`--user-data-dir=${userDataDir}`, ...appArgs], { env: appEnv(switches.join(' '), env), stdio: ['ignore', 'pipe', 'pipe'] })
    spawned?.(child)
    const read = async (/** @type {string} */ file, /** @type {RegExp} */ pattern) => {
      for (const deadline = Date.now() + LAUNCH_MS; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 50))) {
        if (child.exitCode !== null) throw new Error(`The app ended with code ${child.exitCode} while starting`)
        try {
          const found = pattern.exec(fs.readFileSync(file, 'utf8'))
          if (found) return found[1]
        } catch { /* Not written yet. */ }
      }
      throw new Error(`The app wrote no address to ${file}`)
    }
    const host = await Host.connect(await read(logFile, /(ws:\/\/\S+)/))
    const devtools = `ws://127.0.0.1:${(await read(portFile, /^(\d+\r?\n\/\S+)/)).replace(/\r?\n/, '')}`
    const browser = await chromium.connectOverCDP(network ? devtools : await withoutNetworkEvents(devtools))
    return new App(child, browser, host, logFile)
  }

  process() { return this.#child }
  context() { return this.#browser.contexts()[0] }
  windows() { return this.context().pages() }
  /** The DevTools commands of the browser itself, not of one page. */
  devtools() { return this.#browser.newBrowserCDPSession() }

  /** CPU share of the whole machine per process since the last call: `Browser` is
   *  the host process, where the native addons run; the others are WebView2's. */
  async metrics() {
    this.#devtools ??= await this.devtools()
    const { processInfo } = await this.#devtools.send('SystemInfo.getProcessInfo')
    const at = performance.now()
    const webview = processInfo.map(({ id, type, cpuTime }) => {
      const last = this.#sampled.get(id) ?? { cpuTime, at }
      this.#sampled.set(id, { cpuTime, at })
      const percentCPUUsage = 100_000 * (cpuTime - last.cpuTime) / Math.max(1, at - last.at) / os.cpus().length
      return { pid: id, type: type === 'renderer' ? 'Tab' : type === 'browser' ? 'WebView2' : type, cpu: { percentCPUUsage } }
    })
    return [...await this.evaluate(({ app }) => app.getAppMetrics()), ...webview]
  }

  log() { return fs.readFileSync(this.logFile, 'utf8') }

  /** @param {{ timeout?: number }} [options] @returns {Promise<Page>} */
  async firstWindow({ timeout = LAUNCH_MS } = {}) {
    return loaded(this.windows()[0] ?? await this.context().waitForEvent('page', { timeout }))
  }

  /** @overload @param {'window'} event @param {{ timeout?: number }} [options] @returns {Promise<Page>} */
  /** @overload @param {'close'} event @param {{ timeout?: number }} [options] @returns {Promise<void>} */
  /** @param {'window' | 'close'} event @param {{ timeout?: number }} [options] @returns {Promise<Page | void>} */
  async waitForEvent(event, { timeout = 30_000 } = {}) {
    if (event === 'window') return loaded(await this.context().waitForEvent('page', { timeout }))
    if (this.#child.exitCode === null) await once(this.#child, 'exit', { signal: AbortSignal.timeout(timeout) })
  }

  /** Runs `run` in the host process, with the shell's own module.
   *  @template R, [A=undefined]
   *  @param {(shell: Shell, arg: A) => R | Promise<R>} run @param {A} [arg] @returns {Promise<R>} */
  async evaluate(run, arg) {
    const { value } = await this.#host.send('Runtime.evaluate', {
      expression: `(async () => (${AS_JSON})(await (${run})(globalThis.__weftcutShell, ${source(arg)})))()`, awaitPromise: true, returnByValue: true,
    })
    return JSON.parse(value).value
  }

  /** @template R, [A=undefined]
   *  @param {(shell: Shell, arg: A) => R | Promise<R>} run @param {A} [arg] @returns {Promise<Handle<R>>} */
  async evaluateHandle(run, arg) {
    const { objectId } = await this.#host.send('Runtime.evaluate', {
      expression: `(async () => (${run})(globalThis.__weftcutShell, ${source(arg)}))()`, awaitPromise: true,
    })
    if (!objectId) throw new Error('The callback answered no object')
    return new Handle(this.#host, objectId)
  }

  /** The host's side of the window that shows `page`. @param {Page} page */
  browserWindow(page) {
    return this.evaluateHandle(({ BrowserWindow }, url) => {
      const plain = (/** @type {string} */ address) => address.replace('/index.html', '/')
      return /** @type {import('../../src/shell/main').BrowserWindow} */ (BrowserWindow.getAllWindows().find(win => plain(win.webContents.getURL()) === plain(url)))
    }, page.url())
  }

  /** Quits as the user would, and resolves once the process has ended. */
  async close() {
    if (this.#child.exitCode === null) {
      const ended = once(this.#child, 'exit')
      // The host ends while it answers.
      this.evaluate(({ app }) => app.quit()).catch(() => {})
      await ended
    }
    this.#host.close()
    await this.#browser.close()
  }
}
