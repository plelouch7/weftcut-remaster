// Addresses on the app's own URL schemes. Electron serves the schemes
// themselves; a shell whose webview cannot (apps/tauri) serves them on
// addresses of its own and names those before the page's scripts run.

type Scheme = 'weftcut-media' | 'motif'

declare global {
  var __WEFTCUT_SCHEMES__: Record<Scheme, string> | undefined
}

export function schemeUrl(scheme: Scheme, rest: string): string {
  const base = globalThis.__WEFTCUT_SCHEMES__?.[scheme]
  return base === undefined ? `${scheme}://${rest}` : `${base}/${rest}`
}
