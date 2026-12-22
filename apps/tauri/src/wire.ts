// What crosses a page's IPC socket, each message encoded by codec.ts.

/** Page to host. */
export type PageMessage =
  | ['invoke', id: number, channel: string, args: unknown[]]
  | ['send', channel: string, args: unknown[]]
  | PortMessage
/** Host to page. */
export type HostMessage =
  | ['result', id: number, ok: true, value: unknown]
  | ['result', id: number, ok: false, message: string]
  | ['event', channel: string, args: unknown[], ports: number[]]
  | PortMessage
/** Either way, for a port one end of which is in the host. */
export type PortMessage = ['port', id: number, data: unknown] | ['port-closed', id: number]

/** What the host puts in the page before its scripts run. */
export interface PageShell {
  ipc: string
  window: string
  argv: string[]
  media: string
  motif: string
}

/** Channels of the shell itself, beside the app's own. */
export const SHELL_LOADED = '$shell:loaded'
export const SHELL_DRAG = '$shell:drag'
export const SHELL_OPEN = '$shell:open'
export const SHELL_CONSOLE = '$shell:console'
