import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { WebSocket } from 'ws'
import { startPageServer } from './page-server.ts'

const seen = []
const connected = []
const pages = await startPageServer({
  origins: ['http://app.localhost'],
  handler: scheme => scheme === 'none' ? undefined : request => {
    seen.push(request.url)
    return new Response('body', { headers: { 'content-security-policy': 'img-src motif:' } })
  },
  connected: window => connected.push(window),
})
const opens = (url, origin) => new Promise(resolve => {
  const socket = new WebSocket(url, { origin })
  socket.on('open', () => { socket.terminate(); resolve(true) })
  socket.on('error', () => resolve(false))
})
test.after(() => setImmediate(() => process.exit()))

test('each address reaches its own scheme, with the path the app gave', async () => {
  await fetch(`${pages.media}/localhost/C%3A%5Cclip.mp4`)
  await fetch(`${pages.motif}/title/params.html?v=2`)
  assert.deepEqual(seen, ['weftcut-media://localhost/C%3A%5Cclip.mp4', 'motif://title/params.html?v=2'])
})

test('a guessed address, a write and the socket\'s own secret serve nothing', async () => {
  const origin = new URL(pages.media).origin
  const ipcSecret = new URL(pages.ipc).pathname
  const before = seen.length
  for (const [url, method] of [[`${origin}/guess/localhost/x`, 'GET'], [`${origin}${ipcSecret}/localhost/x`, 'GET'], [`${pages.media}/localhost/x`, 'POST']]) {
    assert.equal((await fetch(url, { method })).status, 403)
  }
  assert.equal(seen.length, before)
})

test('only the app\'s own pages, with the secret, get the IPC socket', async () => {
  const ipc = `${pages.ipc}?w=w1`
  assert.equal(await opens(ipc, 'http://evil.example'), false)
  assert.equal(await opens(pages.motif.replace('http', 'ws'), 'http://app.localhost'), false)
  assert.deepEqual(connected, [])
  assert.equal(await opens(ipc, 'http://app.localhost'), true)
  assert.deepEqual(connected, ['w1'])
})

test('a capture window gets one Motif, on an origin of its own', async () => {
  const { port } = new URL(pages.media)
  const get = host => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: '/a/b.js?v=1', headers: { host } }, res => {
    res.resume()
    resolve(res)
  }).on('error', reject))
  const { host } = new URL(pages.motifOrigin('title'))
  const served = await get(host)
  assert.equal(served.statusCode, 200)
  assert.equal(seen.at(-1), 'motif://title/a/b.js?v=1')
  assert.equal(served.headers['access-control-allow-origin'], undefined)
  assert.equal((await get('title.guess.localhost')).statusCode, 403)
})

test('a Motif page\'s policy names its address and not the media one', async () => {
  const policy = (await fetch(`${pages.motif}/title/params.html`)).headers.get('content-security-policy')
  assert.equal(policy, `img-src ${pages.motif}/`)
})
