import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSocial, pkceChallenge, tiktokChunks, type SocialDeps } from './social'
import type { SocialNetwork, SocialPostRequest, SocialProgress } from '../shared/social'

const MIB = 1024 * 1024
let dir: string, file: string, stored: Record<string, string>, progress: SocialProgress[], port: number
type Call = { url: URL; method: string; headers: Headers; body: unknown }
let calls: Call[]

const json = (body: unknown, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers })
const bytes = (call: Call) => (call.body as Blob).size
const form = (call: Call) => Object.fromEntries(call.body as URLSearchParams)

/// A network that answers each request from `answer`; every request is kept.
function social(answer: (call: Call) => Response | Promise<Response>, extra: Partial<SocialDeps> = {}) {
  return createSocial({
    keys: {
      load: () => ({ ...stored }), has: tag => tag in stored,
      set: (tag, value) => { if (value) stored[tag] = value; else delete stored[tag] },
    },
    exportedFile: id => { if (id !== 'job') throw new Error('This export is not finished'); return file },
    openUrl: async () => {}, emit: (_event, p) => { if ((p as SocialProgress).phase) progress.push(p as SocialProgress) },
    sleep: async () => {}, port,
    fetch: (async (input: string, init: RequestInit = {}) => {
      const call = { url: new URL(input), method: init.method ?? 'GET', headers: new Headers(init.headers), body: init.body }
      calls.push(call)
      return answer(call)
    }) as typeof fetch,
    ...extra,
  })
}
const signIn = (n: SocialNetwork, session: object = { access: 'access' }) => {
  stored[`social-app:${n}`] = JSON.stringify({ id: 'app', secret: 'secret' })
  stored[`social-session:${n}`] = JSON.stringify(session)
}
const request = (network: SocialNetwork, more: Partial<SocialPostRequest> = {}): SocialPostRequest =>
  ({ network, jobId: 'job', title: 'Title', text: 'Words', ...more })

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weftcut-social-'))
  file = path.join(dir, 'film.mp4')
  fs.writeFileSync(file, Buffer.alloc(20 * MIB))
  stored = {}; calls = []; progress = []
  const probe = http.createServer().listen(0, '127.0.0.1')
  await new Promise(resolve => probe.once('listening', resolve))
  port = (probe.address() as AddressInfo).port
  await new Promise(resolve => probe.close(resolve))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('signing in', () => {
  it.each(['youtube', 'tiktok', 'x'] as const)('%s: only the redirect carrying our state ends it, and the verifier proves the challenge', async n => {
    let challenge = ''
    const api = social(() => json({ access_token: 'new', refresh_token: 'again', expires_in: 3600 }), {
      openUrl: async href => {
        const q = new URL(href).searchParams
        challenge = q.get('code_challenge')!
        const back = q.get('redirect_uri')!
        expect((await fetch(`${back}?code=forged&state=guess`)).status).toBe(404)
        expect((await fetch(`${back}?code=real&state=${q.get('state')}`)).status).toBe(200)
      },
    })
    await api.connect({ network: n, clientId: ' app ', clientSecret: 'secret' })
    expect(form(calls[0]!).code).toBe('real')
    expect(pkceChallenge(n, form(calls[0]!).code_verifier!)).toBe(challenge)
    expect(api.status()[n]).toEqual({ configured: true, connected: true })
  })

  it('keeps nothing of a refused sign-in', async () => {
    const api = social(() => json({}), { openUrl: async href => {
      const q = new URL(href).searchParams
      await fetch(`${q.get('redirect_uri')}?error=access_denied&state=${q.get('state')}`)
    } })
    await expect(api.connect({ network: 'x', clientId: 'app' })).rejects.toThrow('access_denied')
    expect(stored).toEqual({})
  })

  it('a cancel ends the wait and frees the port', async () => {
    let opened!: () => void
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const api = social(() => json({}), { openUrl: async () => opened() })
    const first = api.connect({ network: 'x', clientId: 'app' })
    await waiting
    api.cancel('x')
    await expect(first).rejects.toThrow('Cancelled')
    const second = api.connect({ network: 'x', clientId: 'app' })
    await new Promise(resolve => setTimeout(resolve, 20))
    api.cancel('x')
    await expect(second).rejects.toThrow('Cancelled')
  })
})

describe('tokens', () => {
  it('refreshes an expired one once for callers that overlap, and stores its replacement', async () => {
    signIn('x', { access: 'old', refresh: 'r1', expiresAt: 0 })
    const api = social(c => c.url.pathname.endsWith('/token')
      ? json({ access_token: 'new', refresh_token: 'r2', expires_in: 7200 }) : json({ data: { username: 'maker' } }))
    await Promise.all([api.target('x'), api.target('x')])
    expect(calls.filter(c => c.url.pathname.endsWith('/token'))).toHaveLength(1)
    expect(JSON.parse(stored['social-session:x']!)).toMatchObject({ access: 'new', refresh: 'r2' })
  })

  it('a refused refresh signs the account out; an outage does not', async () => {
    signIn('x', { access: 'old', refresh: 'r1', expiresAt: 0 })
    await expect(social(() => json({}, 503)).target('x')).rejects.toThrow()
    expect(stored).toHaveProperty('social-session:x')
    await expect(social(() => json({ error: 'invalid_grant' }, 400)).target('x')).rejects.toThrow('connect the account again')
    expect(stored).not.toHaveProperty('social-session:x')
  })

  it('disconnecting drops the session even when the network is unreachable', async () => {
    signIn('youtube')
    await social(() => { throw new TypeError('fetch failed') }).disconnect('youtube', true)
    expect(stored).toEqual({})
  })
})

describe('posting', () => {
  it('sends only a finished export', async () => {
    signIn('x')
    await expect(social(() => json({})).post(request('x', { jobId: 'other' }))).rejects.toThrow('not finished')
    expect(calls).toEqual([])
  })

  it('YouTube resumes from what the server holds after a lost answer', async () => {
    signIn('youtube')
    const size = 20 * MIB
    let held = 0, dropped = false
    const server = http.createServer((req, res) => {
      let got = 0
      req.on('data', (d: Buffer) => { got += d.length })
      req.on('end', () => {
        const start = /^bytes (\d+)-/.exec(req.headers['content-range']!)?.[1]
        if (start !== undefined) {
          expect(Number(start)).toBe(held)
          // The first chunk arrives in part and its answer is lost.
          if (!dropped) { dropped = true; held = 1 * MIB; req.socket.destroy(); return }
          held += got
        }
        if (held === size) res.writeHead(201, { 'Content-Type': 'application/json' }).end('{"id":"vid"}')
        else res.writeHead(308, { Range: `bytes=0-${held - 1}` }).end()
      })
    }).listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
    const session = `http://127.0.0.1:${(server.address() as AddressInfo).port}/session`
    try {
      const api = social(() => json({}), { fetch: ((url: string, init: RequestInit) =>
        url === session ? fetch(url, init) : Promise.resolve(json({}, 200, { location: session }))) as typeof fetch })
      expect(await api.post(request('youtube', { privacy: 'private' }))).toEqual({ url: 'https://youtu.be/vid' })
      expect(held).toBe(size)
    } finally { server.close() }
  })

  it('TikTok gets every byte once, and what was not allowed is disabled', async () => {
    signIn('tiktok')
    const api = social(c => c.url.pathname.endsWith('/init/') ? json({ data: { publish_id: 'p', upload_url: 'https://upload.test/v' }, error: { code: 'ok' } })
      : c.method === 'PUT' ? new Response(null, { status: 201 }) : json({ data: { status: 'PUBLISH_COMPLETE' }, error: { code: 'ok' } }))
    await api.post(request('tiktok', { privacy: 'SELF_ONLY', allowComment: true }))
    const init = JSON.parse(calls[0]!.body as string)
    expect(init.post_info).toMatchObject({ privacy_level: 'SELF_ONLY', disable_comment: false, disable_duet: true, disable_stitch: true })
    const puts = calls.filter(c => c.method === 'PUT')
    expect(puts).toHaveLength(init.source_info.total_chunk_count)
    expect(puts.reduce((sum, c) => sum + bytes(c), 0)).toBe(20 * MIB)
  })

  it('TikTok refusals sent with status 200 are failures', async () => {
    signIn('tiktok')
    await expect(social(() => json({ error: { code: 'spam_risk_too_many_posts', message: '' } })).post(request('tiktok', { privacy: 'SELF_ONLY' })))
      .rejects.toThrow('spam_risk_too_many_posts')
  })

  it('X posts only once its processing succeeded, and never repeats the post', async () => {
    signIn('x')
    let checks = 0
    const api = social(c => {
      const at = c.url.pathname
      if (at.endsWith('/initialize')) return json({ data: { id: '9007199254740993' } })
      if (at.endsWith('/append')) return new Response(null, { status: 204 })
      if (at.endsWith('/finalize')) return json({ data: { processing_info: { state: 'pending', check_after_secs: 1 } } })
      if (at.endsWith('/tweets')) return json({ title: 'Unavailable' }, 503)
      return json({ data: { processing_info: { state: ++checks < 2 ? 'in_progress' : 'succeeded' } } })
    })
    await expect(api.post(request('x'))).rejects.toThrow('Unavailable')
    const posts = calls.filter(c => c.url.pathname.endsWith('/tweets'))
    expect(posts).toHaveLength(1)
    expect(checks).toBe(2)
    expect(JSON.parse(posts[0]!.body as string).media.media_ids).toEqual(['9007199254740993'])
    expect(progress.at(-1)?.phase).toBe('posting')
  })

  it('Facebook posts with the chosen Page’s own token', async () => {
    signIn('facebook')
    const api = social(c => c.url.pathname.endsWith('/me/accounts') ? json({ data: [
      { id: '1', name: 'One', access_token: 'page-1', tasks: ['CREATE_CONTENT'] }, { id: '2', name: 'Two', access_token: 'page-2', tasks: ['ANALYZE'] }] })
      : c.url.pathname.endsWith('/uploads') ? json({ id: 'upload:s' })
      : c.url.pathname.endsWith('/videos') ? json({ id: '77' })
      : json(c.method === 'GET' ? { file_offset: '0' } : { h: 'handle' }))
    expect(await api.target('facebook')).toEqual({ pages: [{ id: '1', name: 'One' }] })
    expect(await api.post(request('facebook', { pageId: '1' }))).toEqual({ url: 'https://www.facebook.com/77' })
    const sent = calls.at(-1)!.body as FormData
    expect(sent.get('access_token')).toBe('page-1')
    expect(sent.get('fbuploader_video_file_chunk')).toBe('handle')
    await expect(api.post(request('facebook', { pageId: '2' }))).rejects.toThrow('not available')
  })
})

it('TikTok chunks cover the file with none under the 5 MB minimum', () => {
  for (const size of [1, 5 * MIB, 19 * MIB, 20 * MIB, 50_000_123, 4096 * MIB]) {
    const { chunk, count } = tiktokChunks(size)
    const last = size - chunk * (count - 1)
    expect(last).toBeGreaterThanOrEqual(chunk)
    expect(last).toBeLessThan(count === 1 ? 64 * MIB : 2 * chunk)
  }
})
