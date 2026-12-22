// The loopback server the pages talk to: one WebSocket per page for IPC, and
// HTTP for what Electron served on `weftcut-media:` and `motif:`.
//
// Each of the three has its own secret in its URL, because they are trusted
// differently: a Motif's own page sees the `motif` one (it is its address), and
// must not learn from it how to read media or to reach the IPC.

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { WebSocketServer, type WebSocket } from 'ws'

export type SchemeHandler = (request: { url: string; method: string; headers: Headers }) => Response | Promise<Response>
export interface PageAddresses {
  ipc: string
  media: string
  motif: string
  /** The origin a capture window opens one Motif on. Each Motif has its own,
   *  as `motif://<id>` gave it, so no Motif can read another's files. */
  motifOrigin(id: string): string
}

const secret = (): string => randomBytes(32).toString('base64url')
const same = (a: string, b: string): boolean => {
  const left = Buffer.from(a), right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

export async function startPageServer(options: {
  /** The only origins a page's IPC socket may come from. */
  origins: readonly string[]
  handler(scheme: string): SchemeHandler | undefined
  connected(window: string, socket: WebSocket): void
}): Promise<PageAddresses> {
  const secrets = { ipc: secret(), media: secret(), motif: secret() }
  // Host names keep no case, so this one is hex.
  const captureHost = `.${randomBytes(16).toString('hex')}.localhost`
  const server = createServer((req, res) => {
    serve(req, res).catch(error => {
      // A page that left mid-response is not an error.
      if (!res.destroyed) console.warn('[shell] page request failed', error)
      if (res.headersSent) res.destroy()
      else res.writeHead(500).end()
    })
  })

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const [, key = '', ...rest] = (req.url ?? '/').split('/')
    const name = (req.headers.host ?? '').replace(/:\d+$/, '')
    const captured = same(name.slice(-captureHost.length), captureHost) ? name.slice(0, -captureHost.length) : null
    const scheme = captured !== null ? 'motif' : same(key, secrets.media) ? 'weftcut-media' : same(key, secrets.motif) ? 'motif' : null
    const handler = scheme && options.handler(scheme)
    if (!handler || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(403).end(); return }
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value)
    const response = await handler({ url: captured !== null ? `motif://${captured}${req.url}` : `${scheme}://${rest.join('/')}`, method: req.method, headers })
    const out: Record<string, string> = {}
    response.headers.forEach((value, name) => { out[name] = value })
    // The page is `http://tauri.localhost`; every scheme was open to it in Electron.
    if (captured === null) out['access-control-allow-origin'] ??= '*'
    if (scheme === 'motif' && captured === null && out['content-security-policy']) {
      // The policy names the `motif:` scheme, which is this address here.
      out['content-security-policy'] = out['content-security-policy'].replaceAll('motif:', `http://127.0.0.1:${port}/${secrets.motif}/`)
    }
    res.writeHead(response.status, out)
    if (!response.body || req.method === 'HEAD') { res.end(); return }
    await pipeline(Readable.fromWeb(response.body as never), res).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error
    })
  }

  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 })
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (!same(url.pathname.slice(1), secrets.ipc) || !options.origins.includes(req.headers.origin ?? '')) {
      socket.destroy()
      return
    }
    sockets.handleUpgrade(req, socket, head, client => options.connected(url.searchParams.get('w') ?? '', client))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  return {
    ipc: `ws://127.0.0.1:${port}/${secrets.ipc}`,
    media: `http://127.0.0.1:${port}/${secrets.media}`,
    motif: `http://127.0.0.1:${port}/${secrets.motif}`,
    motifOrigin: id => `http://${id}${captureHost}:${port}`,
  }
}
