// The host process's link to the Rust shell that started it. Requests go out as
// marked lines on stdout, which also carries plain logs; replies and window
// events come in as lines on stdin. The shell's end of it is src-tauri/src/link.rs.

import { createInterface } from 'node:readline'

/** What the shell knew when it started this process (`WEFTCUT_SHELL_BOOT`). */
export interface ShellBoot {
  version: string
  packaged: boolean
  exe: string
  resources: string
  argv: string[]
  paths: Record<string, string>
  displays: ShellDisplay[]
  /** Where a page reads media files; the shell serves it (media.rs). */
  media: string
}
export interface ShellRect { x: number; y: number; width: number; height: number }
export interface ShellDisplay { id: number; label?: string; primary: boolean; scaleFactor: number; bounds: ShellRect; workArea: ShellRect }
/** BGRA pixels in memory this process has to map (pixels.rs). */
export interface ShellPicture { width: number; height: number; handle: number }
export interface ShellWindowState extends ShellRect {
  maximized: boolean
  minimized: boolean
  fullscreen: boolean
  focused: boolean
  visible: boolean
}
export type ShellEvent =
  | { event: 'state'; win: string; state: ShellWindowState }
  | { event: 'close-requested' | 'destroyed'; win: string }
  /** A capture window drew a picture (capture.rs). */
  | { event: 'paint'; win: string } & ShellPicture
  | { event: 'second-instance'; argv: string[]; cwd: string }

const MARK = '\x1e'
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
const listeners = new Set<(event: ShellEvent) => void>()
let sequence = 0

export const boot = JSON.parse(process.env.WEFTCUT_SHELL_BOOT ?? 'null') as ShellBoot
if (!boot) throw new Error('This program is the host process of the WeftCut shell; start the shell instead.')
delete process.env.WEFTCUT_SHELL_BOOT

export function request<T = void>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const id = ++sequence
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
    process.stdout.write(`${MARK}${JSON.stringify({ id, cmd, args })}\n`)
  })
}

export function onShellEvent(listener: (event: ShellEvent) => void): void { listeners.add(listener) }

/** Runs `gone` once the shell's end of the link closes: it exited or crashed. */
export function onShellGone(gone: () => void): void { lines.on('close', gone) }

const lines = createInterface({ input: process.stdin })
lines.on('line', line => {
  const message = JSON.parse(line) as ShellEvent | { reply: number; ok?: unknown; error?: string }
  if ('event' in message) {
    for (const listener of listeners) listener(message)
    return
  }
  const waiting = pending.get(message.reply)
  pending.delete(message.reply)
  if (message.error !== undefined) waiting?.reject(new Error(message.error))
  else waiting?.resolve(message.ok)
})
