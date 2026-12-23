// Addresses on the app's own URL schemes. WebView2 cannot serve them, so the
// shell serves each on a loopback address it names before the page's scripts run.

type Scheme = 'weftcut-media' | 'motif'

declare global {
  var __WEFTCUT_SCHEMES__: Record<Scheme, string> | undefined
}

export function schemeUrl(scheme: Scheme, rest: string): string {
  const base = globalThis.__WEFTCUT_SCHEMES__?.[scheme]
  return base === undefined ? `${scheme}://${rest}` : `${base}/${rest}`
}
