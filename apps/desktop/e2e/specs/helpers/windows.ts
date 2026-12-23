import { execFileSync } from 'node:child_process'
import type { App } from './driver'

/** What the OS clipboard holds. */
export const clipboardText = (): string =>
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Clipboard -Raw'], { encoding: 'utf8', windowsHide: true }).trimEnd()

/** The pid of the helper process that runs the built `script`, or 0 while none does. */
export const helperPid = (app: App, script: string): Promise<number> => app.evaluate((_shell, script) => {
  const { _getActiveHandles } = process as unknown as { _getActiveHandles(): { pid?: number; spawnargs?: string[] }[] }
  return _getActiveHandles.call(process).find(child => child.spawnargs?.some(arg => arg.includes(script)))?.pid ?? 0
}, script)

/** Evaluates `expression` in the capture window of the Motif `id`, where the
 *  Motif itself is `frames[0]`. */
export const inCapture = <T>(app: App, id: string, expression: string): Promise<T> => app.evaluate(async ({ BrowserWindow }, { id, expression }) => {
  const host = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().startsWith(`motif://${id}/`))!
  const { result, exceptionDetails } = await host.captureCommand('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }) as
    { result: { value: T }; exceptionDetails?: { exception?: { description?: string } } }
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description)
  return result.value
}, { id, expression })
