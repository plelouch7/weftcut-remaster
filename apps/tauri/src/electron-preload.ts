// `electron` as the preload scripts import it, over the page's socket. The
// preload runs in the page's own world here: WebView2 has no isolated one, so
// `contextBridge` only names the object.

import { decode, encode } from './codec'
import { SHELL_CONSOLE, SHELL_DRAG, SHELL_LOADED, SHELL_OPEN, type HostMessage, type PageMessage, type PageShell } from './wire'

declare const __WEFTCUT_PAGE__: PageShell
const shell = __WEFTCUT_PAGE__
Object.assign(window, { __WEFTCUT_SCHEMES__: { 'weftcut-media': shell.media, motif: shell.motif } })

type Listener = (event: { ports: MessagePort[]; senderId: number }, ...args: unknown[]) => void
const listeners = new Map<string, Listener[]>()
const calls = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
const ports = new Map<number, MessagePort>()
let sequence = 0

const socket = new WebSocket(`${shell.ipc}?w=${encodeURIComponent(shell.window)}`)
socket.binaryType = 'arraybuffer'
let waiting: Uint8Array<ArrayBuffer>[] | null = []
socket.onopen = () => {
  for (const message of waiting ?? []) socket.send(message)
  waiting = null
}
socket.onclose = () => {
  for (const call of calls.values()) call.reject(new Error('The WeftCut host process is gone'))
  calls.clear()
}
const post = (message: PageMessage): void => {
  const bytes = encode(message)
  if (waiting) waiting.push(bytes)
  else socket.send(bytes)
}

socket.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
  const message = decode(new Uint8Array(data)) as HostMessage
  switch (message[0]) {
    case 'result': {
      const call = calls.get(message[1])
      calls.delete(message[1])
      if (message[2]) call?.resolve(message[3])
      else call?.reject(new Error(message[3]))
      return
    }
    case 'event': {
      const event = { ports: message[3].map(adoptPort), senderId: 0 }
      for (const listener of [...listeners.get(message[1]) ?? []]) {
        try { listener(event, ...message[2]) } catch (error) { console.error(error) }
      }
      return
    }
    case 'port': ports.get(message[1])?.postMessage(message[2]); return
    case 'port-closed': ports.get(message[1])?.close(); ports.delete(message[1])
  }
}

/** The page's end of a port whose other end is in the host. */
function adoptPort(id: number): MessagePort {
  const { port1, port2 } = new MessageChannel()
  ports.set(id, port1)
  port1.onmessage = event => post(['port', id, event.data])
  // Chromium 122+; not in the DOM types yet.
  port1.addEventListener('close', () => {
    if (ports.delete(id)) post(['port-closed', id])
  })
  return port2
}

export const ipcRenderer = {
  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = ++sequence
      calls.set(id, { resolve, reject })
      try { post(['invoke', id, channel, args]) }
      catch (error) { calls.delete(id); reject(error as Error) }
    })
  },
  send(channel: string, ...args: unknown[]): void { post(['send', channel, args]) },
  on(channel: string, listener: Listener) {
    listeners.set(channel, [...listeners.get(channel) ?? [], listener])
    return ipcRenderer
  },
  once(channel: string, listener: Listener) {
    const once: Listener = (event, ...args) => { ipcRenderer.removeListener(channel, once); listener(event, ...args) }
    onceOf.set(listener, once)
    return ipcRenderer.on(channel, once)
  },
  removeListener(channel: string, listener: Listener) {
    const kept = [...listeners.get(channel) ?? []]
    const at = kept.findIndex(each => each === listener || each === onceOf.get(listener))
    if (at >= 0) kept.splice(at, 1)
    listeners.set(channel, kept)
    return ipcRenderer
  },
  removeAllListeners(channel: string) { listeners.delete(channel); return ipcRenderer },
}
const onceOf = new WeakMap<Listener, Listener>()

export const contextBridge = {
  exposeInMainWorld(name: string, api: unknown): void { (window as unknown as Record<string, unknown>)[name] = api },
}

/** No texture crosses into a WebView2 page; every lane that needs one is off
 *  in the host (native-decode.cjs). */
export const sharedTexture = { setSharedTextureReceiver(): void {} }

/** WebView2 gives a page no path for a dropped file. */
export const webUtils = { getPathForFile: (): string => '' }

// --- What Chromium's shell did for the page in Electron ---------------------

const NOT_DRAGGABLE = 'button, a, input, select, textarea, [role="button"], [contenteditable], [role="dialog"], [role="menu"], [role="listbox"]'
window.addEventListener('mousedown', event => {
  if (event.button !== 0 || !(event.target instanceof Element)) return
  // The recording control is one drag region, marked in its styles only.
  const region = event.target.closest('[data-drag-region]')
    ?? (getComputedStyle(document.body).getPropertyValue('app-region') === 'drag' ? document.body : null)
  const control = event.target.closest(NOT_DRAGGABLE)
  if (!region || (control && region.contains(control))) return
  event.preventDefault()
  ipcRenderer.send(SHELL_DRAG, event.detail)
})
window.open = (url?: string | URL) => {
  if (/^https:\/\//i.test(String(url))) ipcRenderer.send(SHELL_OPEN, String(url))
  return null
}
for (const [level, name] of [['warning', 'warn'], ['error', 'error']] as const) {
  const original = console[name].bind(console)
  console[name] = (...args: unknown[]) => {
    original(...args)
    const text = args.map(arg => arg instanceof Error ? arg.stack ?? arg.message : typeof arg === 'string' ? arg : safeJson(arg)).join(' ')
    if (socket.readyState <= WebSocket.OPEN) ipcRenderer.send(SHELL_CONSOLE, level, text.slice(0, 16_384))
  }
}
window.addEventListener('error', event => ipcRenderer.send(SHELL_CONSOLE, 'error', `Uncaught ${event.error?.stack ?? event.message} (${event.filename}:${event.lineno})`))
window.addEventListener('unhandledrejection', event => ipcRenderer.send(SHELL_CONSOLE, 'error', `Uncaught (in promise) ${event.reason?.stack ?? event.reason}`))
window.addEventListener('securitypolicyviolation', event => ipcRenderer.send(SHELL_CONSOLE, 'error', `CSP ${event.violatedDirective}: ${event.blockedURI}`))
window.addEventListener('load', () => ipcRenderer.send(SHELL_LOADED))

function safeJson(value: unknown): string {
  try { return JSON.stringify(value) ?? String(value) } catch { return String(value) }
}
