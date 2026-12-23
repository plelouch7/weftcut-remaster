// What crosses a page's IPC socket, each message encoded by codec.ts.

/** Page to host. */
export type PageMessage =
  | ['invoke', id: number, channel: string, args: unknown[]]
  | ['send', channel: string, args: unknown[]]
  /** The page has a large part to send and no shared memory yet. */
  | ['share']
  | PortMessage
  | SharedMessage
/** Host to page. */
export type HostMessage =
  | ['result', id: number, ok: true, value: unknown]
  | ['result', id: number, ok: false, message: string]
  | ['event', channel: string, args: unknown[], ports: number[]]
  | PortMessage
  | SharedMessage
/** Either way, for a port one end of which is in the host. */
export type PortMessage = ['port', id: number, data: unknown] | ['port-closed', id: number]

/** About the shared memory (shared.ts). `shared`: this end has mapped number
 *  `id`. The page says it first, and uses it once the host has answered. */
export type SharedMessage = ['shared', id: number] | ['taken', count: number]

/** What the host puts in the page before its scripts run. */
export interface PageShell {
  ipc: string
  window: string
  argv: string[]
  media: string
  motif: string
}

/** A page's `getDisplayMedia`, by the page's own number. */
export interface CaptureRequest { capture: number; maxHeight: number | null; fps: number; audio: boolean }

/** Channels of the shell itself, beside the app's own. */
export const SHELL_LOADED = '$shell:loaded'
export const SHELL_DRAG = '$shell:drag'
export const SHELL_OPEN = '$shell:open'
export const SHELL_CONSOLE = '$shell:console'
export const SHELL_CAPTURE = '$shell:capture'
export const SHELL_CAPTURE_STOP = '$shell:capture-stop'
