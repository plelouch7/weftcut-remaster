// Posts a finished export to a social network: browser sign-in (OAuth
// authorization code over a loopback redirect), token storage and the upload.
// The forms are in renderer/social/; docs/export.md "Posting to social
// networks" holds the limits each network puts on a developer app.
import { createHash, randomBytes } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  SOCIAL_CHANGED, SOCIAL_NETWORKS, SOCIAL_PROGRESS, SOCIAL_REDIRECT_PORT, socialFileType, socialRedirectUri,
  type SocialConnectRequest, type SocialNetwork, type SocialPostRequest, type SocialPostResult,
  type SocialProgress, type SocialStatus, type SocialTarget,
} from '../shared/social'

const MIB = 1024 * 1024
const SIGN_IN_TIMEOUT_MS = 5 * 60_000
const PROCESSING_TIMEOUT_MS = 20 * 60_000
const REFRESH_MARGIN_MS = 60_000
const ATTEMPTS = 5
const GRAPH = 'https://graph.facebook.com/v27.0'
const TIKTOK = 'https://open.tiktokapis.com/v2'
const X = 'https://api.x.com/2'

interface AppKeys { id: string; secret: string }
interface Session { access: string; refresh?: string; expiresAt?: number }
type Json = Record<string, any>

export interface SocialDeps {
  keys: { load(): Record<string, string>; set(tag: string, value: string): void; has(tag: string): boolean }
  /// The file a completed export job wrote. Throws for any other job.
  exportedFile(jobId: string): string
  openUrl(url: string): Promise<void>
  emit(event: string, payload: unknown): void
  fetch?: typeof fetch
  sleep?(ms: number, signal: AbortSignal): Promise<unknown>
  port?: number
}

class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

const OAUTH: Record<SocialNetwork, { authorize: string; token: string; scope: string; extra?: Record<string, string> }> = {
  youtube: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token',
    scope: 'https://www.googleapis.com/auth/youtube.upload',
    extra: { access_type: 'offline', prompt: 'consent select_account' },
  },
  tiktok: {
    authorize: 'https://www.tiktok.com/v2/auth/authorize/', token: `${TIKTOK}/oauth/token/`,
    scope: 'user.info.basic,video.publish',
  },
  facebook: {
    authorize: 'https://www.facebook.com/v27.0/dialog/oauth', token: `${GRAPH}/oauth/access_token`,
    scope: 'pages_show_list,pages_read_engagement,pages_manage_posts',
  },
  x: {
    authorize: 'https://x.com/i/oauth2/authorize', token: `${X}/oauth2/token`,
    scope: 'tweet.read tweet.write users.read media.write offline.access',
  },
}

const appTag = (n: SocialNetwork): string => `social-app:${n}`
const sessionTag = (n: SocialNetwork): string => `social-session:${n}`
const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` })

export function assertNetwork(value: unknown): SocialNetwork {
  if (!SOCIAL_NETWORKS.includes(value as SocialNetwork)) throw new Error('Unknown social network')
  return value as SocialNetwork
}

/// The refusal in a response body. TikTok also refuses with status 200.
function refusal(body: Json, ok: boolean): string | undefined {
  const e = body.error
  if (typeof e === 'string') return String(body.error_description ?? e)
  if (e && typeof e === 'object' && (e.code !== 'ok' || !ok)) return String(e.message || e.code)
  return ok ? undefined : body.detail ?? body.errors?.[0]?.message ?? body.title
}

/// TikTok's desktop sign-in takes the PKCE challenge in hex, not RFC 7636's
/// base64url: the standard form fails its token exchange.
export const pkceChallenge = (network: SocialNetwork, verifier: string): string =>
  createHash('sha256').update(verifier).digest(network === 'tiktok' ? 'hex' : 'base64url')

/// TikTok folds the remainder into the last chunk, which may then exceed
/// `chunk`; a file under two chunks goes whole.
export function tiktokChunks(size: number, chunk = 10 * MIB): { chunk: number; count: number } {
  const count = Math.floor(size / chunk)
  return count < 2 ? { chunk: size, count: 1 } : { chunk, count }
}

const CALLBACK_PAGE = '<!doctype html><meta charset="utf-8"><title>WeftCut</title><p style="font:16px system-ui;margin:3em">WeftCut: you can close this tab.</p>'

/// Serves the loopback redirect until it brings the code for `state`.
async function listenForCode(port: number, state: string, signal: AbortSignal): Promise<{ code: Promise<string>; close(): void }> {
  let settle!: { resolve(code: string): void; reject(error: Error): void }
  const code = new Promise<string>((resolve, reject) => { settle = { resolve, reject } })
  // The sign-in can fail while the browser is still being opened.
  code.catch(() => {})
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    // Any page can call this port; only the redirect we asked for has the state.
    if (url.pathname !== '/callback' || url.searchParams.get('state') !== state) { res.writeHead(404).end(); return }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' }).end(CALLBACK_PAGE)
    const value = url.searchParams.get('code')
    if (value) settle.resolve(value)
    else settle.reject(new Error(url.searchParams.get('error_description') ?? url.searchParams.get('error') ?? 'The sign-in returned no code'))
  })
  const abort = (): void => settle.reject(signal.reason as Error)
  signal.addEventListener('abort', abort, { once: true })
  await new Promise<void>((resolve, reject) => {
    server.once('error', e => reject(new Error(`Port ${port} is needed for the sign-in and is not available: ${e.message}`)))
    server.listen(port, '127.0.0.1', resolve)
  })
  return { code, close: () => { signal.removeEventListener('abort', abort); server.close() } }
}

export function createSocial(deps: SocialDeps) {
  const request = deps.fetch ?? fetch
  const sleep = deps.sleep ?? ((ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }))
  const port = deps.port ?? SOCIAL_REDIRECT_PORT
  /// The sign-in or post each network is running; `committed` ends its cancel.
  const running = new Map<SocialNetwork, { abort: AbortController; committed: boolean }>()
  /// A refresh replaces the stored refresh token, so two at once would leave
  /// the later one holding a dead token.
  const refreshing = new Map<SocialNetwork, Promise<string>>()

  const read = <T>(tag: string): T | undefined => {
    const raw = deps.keys.load()[tag]
    return raw ? JSON.parse(raw) as T : undefined
  }
  const saveSession = (n: SocialNetwork, session: Session | null): void => {
    deps.keys.set(sessionTag(n), session ? JSON.stringify(session) : '')
    deps.emit(SOCIAL_CHANGED, {})
  }

  async function api(url: string, init: RequestInit): Promise<{ body: Json; res: Response }> {
    const res = await request(url, init)
    const text = await res.text()
    let body: Json = {}
    try { body = (JSON.parse(text) as Json | null) ?? {} } catch { /* The status below still speaks. */ }
    const message = refusal(body, res.ok)
    if (message !== undefined || !res.ok) throw new ApiError(message ?? `The network answered HTTP ${res.status}`, res.status)
    return { body, res }
  }
  const postJson = async (url: string, token: string, body: unknown, signal: AbortSignal, headers: Record<string, string> = {}) =>
    api(url, { method: 'POST', signal, body: JSON.stringify(body), headers: { ...bearer(token), 'Content-Type': 'application/json; charset=UTF-8', ...headers } })

  const transient = (e: unknown): boolean =>
    e instanceof ApiError ? e.status >= 500 || e.status === 429 : e instanceof TypeError
  async function retry<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try { return await run() } catch (e) {
        if (signal.aborted || !transient(e) || attempt === ATTEMPTS) throw e
        await sleep(1000 * 2 ** attempt, signal)
      }
    }
  }

  async function tokenCall(n: SocialNetwork, app: AppKeys, params: Record<string, string>, signal?: AbortSignal): Promise<Session> {
    const form = new URLSearchParams(params)
    const headers: Record<string, string> = {}
    if (n === 'x' && app.secret) headers.Authorization = `Basic ${Buffer.from(`${app.id}:${app.secret}`).toString('base64')}`
    else {
      form.set(n === 'tiktok' ? 'client_key' : 'client_id', app.id)
      if (app.secret) form.set('client_secret', app.secret)
    }
    const { body } = await api(OAUTH[n].token, { method: 'POST', headers, body: form, signal: signal ?? null })
    if (typeof body.access_token !== 'string') throw new Error('The network returned no access token')
    return {
      access: body.access_token,
      ...(body.refresh_token ? { refresh: String(body.refresh_token) } : {}),
      ...(body.expires_in ? { expiresAt: Date.now() + Number(body.expires_in) * 1000 } : {}),
    }
  }

  async function accessToken(n: SocialNetwork): Promise<string> {
    const pending = refreshing.get(n)
    if (pending) return pending
    const session = read<Session>(sessionTag(n))
    const app = read<AppKeys>(appTag(n))
    if (!session || !app) throw new Error('This account is not connected')
    if (session.expiresAt === undefined || session.expiresAt - REFRESH_MARGIN_MS > Date.now()) return session.access
    const expired = (): Error => { saveSession(n, null); return new Error('The sign-in expired: connect the account again') }
    if (!session.refresh) throw expired()
    const refresh = session.refresh
    const run = (async () => {
      try {
        const next = await tokenCall(n, app, { grant_type: 'refresh_token', refresh_token: refresh })
        saveSession(n, { refresh, ...next })
        return next.access
      } catch (e) {
        // TikTok refuses with status 200.
        if (e instanceof ApiError && !transient(e)) throw expired()
        throw e
      }
    })().finally(() => refreshing.delete(n))
    refreshing.set(n, run)
    return run
  }

  async function exclusive<T>(n: SocialNetwork, work: (signal: AbortSignal, commit: () => void) => Promise<T>): Promise<T> {
    if (running.has(n)) throw new Error('This network is already busy')
    const entry = { abort: new AbortController(), committed: false }
    running.set(n, entry)
    try { return await work(entry.abort.signal, () => { entry.committed = true }) }
    finally { running.delete(n) }
  }

  async function connect(args: SocialConnectRequest): Promise<void> {
    const n = assertNetwork(args.network)
    const id = args.clientId?.trim()
    const app = id ? { id, secret: args.clientSecret?.trim() ?? '' } : read<AppKeys>(appTag(n))
    if (!app) throw new Error('Enter the developer app keys first')
    await exclusive(n, async cancelled => {
      const signal = AbortSignal.any([cancelled, AbortSignal.timeout(SIGN_IN_TIMEOUT_MS)])
      const state = randomBytes(24).toString('base64url')
      const verifier = randomBytes(48).toString('base64url')
      const redirect = socialRedirectUri(n, port)
      const oauth = OAUTH[n]
      const url = new URL(oauth.authorize)
      url.search = new URLSearchParams({
        [n === 'tiktok' ? 'client_key' : 'client_id']: app.id, redirect_uri: redirect, response_type: 'code',
        scope: oauth.scope, state,
        ...(n === 'facebook' ? {} : { code_challenge: pkceChallenge(n, verifier), code_challenge_method: 'S256' }),
        ...oauth.extra,
      }).toString()
      const callback = await listenForCode(port, state, signal)
      let session: Session
      try {
        await deps.openUrl(url.href)
        const code = await callback.code
        session = await tokenCall(n, app, { grant_type: 'authorization_code', code, redirect_uri: redirect,
          ...(n === 'facebook' ? {} : { code_verifier: verifier }) }, signal)
      } finally { callback.close() }
      // The code buys an hours-long token; this one lasts about 60 days.
      if (n === 'facebook') session = await tokenCall(n, app, { grant_type: 'fb_exchange_token', fb_exchange_token: session.access }, signal)
      deps.keys.set(appTag(n), JSON.stringify(app))
      saveSession(n, session)
    })
  }

  /// Withdraws the grant at the network when it can be reached; the stored
  /// tokens go either way.
  async function disconnect(n: SocialNetwork, forget: boolean): Promise<void> {
    if (running.has(n)) throw new Error('This network is already busy')
    const session = read<Session>(sessionTag(n))
    const app = read<AppKeys>(appTag(n))
    if (forget) deps.keys.set(appTag(n), '')
    saveSession(n, null)
    if (!session || !app) return
    const token = session.refresh ?? session.access
    const signal = AbortSignal.timeout(10_000)
    const revoke = {
      youtube: () => api('https://oauth2.googleapis.com/revoke', { method: 'POST', body: new URLSearchParams({ token }), signal }),
      tiktok: () => api(`${TIKTOK}/oauth/revoke/`, { method: 'POST', signal,
        body: new URLSearchParams({ client_key: app.id, client_secret: app.secret, token: session.access }) }),
      facebook: () => api(`${GRAPH}/me/permissions`, { method: 'DELETE', headers: bearer(session.access), signal }),
      x: () => api(`${X}/oauth2/revoke`, { method: 'POST', signal,
        headers: app.secret ? { Authorization: `Basic ${Buffer.from(`${app.id}:${app.secret}`).toString('base64')}` } : {},
        body: new URLSearchParams({ token, ...(app.secret ? {} : { client_id: app.id }) }) }),
    }[n]
    await revoke().catch(e => console.warn(`[social] ${n} revoke failed:`, e instanceof Error ? e.message : e))
  }

  async function facebookPages(signal: AbortSignal): Promise<{ id: string; name: string; token: string }[]> {
    const { body } = await api(`${GRAPH}/me/accounts?fields=id,name,access_token,tasks&limit=100`, { headers: bearer(await accessToken('facebook')), signal })
    return (body.data as Json[] ?? []).filter(p => !p.tasks || p.tasks.includes('CREATE_CONTENT'))
      .map(p => ({ id: String(p.id), name: String(p.name), token: String(p.access_token) }))
  }

  async function target(n: SocialNetwork): Promise<SocialTarget> {
    const signal = AbortSignal.timeout(30_000)
    switch (n) {
      // The upload scope cannot read the channel; Google's own page chose it.
      case 'youtube': return {}
      case 'x': {
        const { body } = await api(`${X}/users/me`, { headers: bearer(await accessToken(n)), signal })
        return { account: `@${body.data?.username}` }
      }
      case 'facebook': return { pages: (await facebookPages(signal)).map(({ id, name }) => ({ id, name })) }
      case 'tiktok': {
        const { data } = (await postJson(`${TIKTOK}/post/publish/creator_info/query/`, await accessToken(n), {}, signal)).body
        return { account: String(data.creator_nickname), tiktok: {
          privacy: data.privacy_level_options, comment: !data.comment_disabled, duet: !data.duet_disabled,
          stitch: !data.stitch_disabled, maxDurationS: data.max_video_post_duration_sec } }
      }
    }
  }

  interface Upload {
    post: SocialPostRequest; blob: Blob; type: string; name: string; signal: AbortSignal
    report(phase: SocialProgress['phase'], progress?: number): void
    /// From here the network holds the post, so a cancel no longer applies.
    commit(): void
  }

  async function postYoutube({ post, blob, type, signal, report }: Upload): Promise<SocialPostResult> {
    const { res } = await postJson('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', await accessToken('youtube'), {
      snippet: { title: post.title, description: post.text },
      status: { privacyStatus: post.privacy, selfDeclaredMadeForKids: post.madeForKids === true },
    }, signal, { 'X-Upload-Content-Length': String(blob.size), 'X-Upload-Content-Type': type })
    const session = res.headers.get('location')
    if (!session) throw new Error('YouTube opened no upload session')
    /// 308 answers how far the upload got; success answers the video.
    const put = async (range: string, body: Blob | null): Promise<{ next: number } | { id: string }> => {
      const answer = await request(session, { method: 'PUT', body, signal, headers: { ...bearer(await accessToken('youtube')), 'Content-Range': range } })
      const text = await answer.text()
      if (answer.status === 308) return { next: Number(/-(\d+)$/.exec(answer.headers.get('range') ?? '')?.[1] ?? -1) + 1 }
      let json: Json = {}
      try { json = JSON.parse(text) as Json } catch { /* The status below still speaks. */ }
      if (!answer.ok) throw new ApiError(refusal(json, false) ?? `YouTube answered HTTP ${answer.status}`, answer.status)
      return { id: String(json.id) }
    }
    for (let offset = 0, failures = 0; ;) {
      report('upload', offset / blob.size)
      const end = Math.min(offset + 16 * MIB, blob.size)
      let answer: Awaited<ReturnType<typeof put>>
      try { answer = await put(`bytes ${offset}-${end - 1}/${blob.size}`, blob.slice(offset, end)) }
      catch (e) {
        if (signal.aborted || !transient(e) || ++failures === ATTEMPTS) throw e
        await sleep(1000 * 2 ** failures, signal)
        // Part of the chunk may have arrived, or all of it with its answer lost.
        answer = await retry(signal, () => put(`bytes */${blob.size}`, null))
      }
      if ('id' in answer) return { url: `https://youtu.be/${encodeURIComponent(answer.id)}` }
      if (answer.next > offset) failures = 0
      else if (++failures >= ATTEMPTS) throw new Error('YouTube stopped accepting the upload')
      offset = answer.next
    }
  }

  async function postTiktok({ post, blob, type, signal, report, commit }: Upload): Promise<SocialPostResult> {
    const { chunk, count } = tiktokChunks(blob.size)
    const { data } = (await postJson(`${TIKTOK}/post/publish/video/init/`, await accessToken('tiktok'), {
      post_info: {
        title: post.text, privacy_level: post.privacy, disable_comment: !post.allowComment, disable_duet: !post.allowDuet,
        disable_stitch: !post.allowStitch, brand_organic_toggle: post.yourBrand === true, brand_content_toggle: post.brandedContent === true,
      },
      source_info: { source: 'FILE_UPLOAD', video_size: blob.size, chunk_size: chunk, total_chunk_count: count },
    }, signal)).body
    for (let i = 0; i < count; i++) {
      report('upload', i / count)
      const start = i * chunk, end = i === count - 1 ? blob.size : start + chunk
      await retry(signal, () => api(data.upload_url, { method: 'PUT', body: blob.slice(start, end), signal,
        headers: { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end - 1}/${blob.size}` } }))
    }
    // The last chunk made TikTok post the video.
    commit()
    report('posting')
    for (const until = Date.now() + PROCESSING_TIMEOUT_MS; Date.now() < until;) {
      await sleep(5000, signal)
      const status = (await retry(signal, async () => postJson(`${TIKTOK}/post/publish/status/fetch/`, await accessToken('tiktok'), { publish_id: data.publish_id }, signal))).body.data
      if (status.status === 'PUBLISH_COMPLETE') return {}
      if (status.status === 'FAILED') throw new Error(`TikTok refused the video: ${status.fail_reason}`)
    }
    return { pending: true }
  }

  async function postFacebook({ post, blob, type, name, signal, report, commit }: Upload): Promise<SocialPostResult> {
    const page = (await facebookPages(signal)).find(p => p.id === post.pageId)
    if (!page) throw new Error('This Facebook Page is not available to the connected account')
    const token = await accessToken('facebook')
    const app = read<AppKeys>(appTag('facebook'))!
    const { body: session } = await api(`${GRAPH}/${encodeURIComponent(app.id)}/uploads`, { method: 'POST', signal,
      body: new URLSearchParams({ file_name: name, file_length: String(blob.size), file_type: type, access_token: token }) })
    const authorization = { Authorization: `OAuth ${token}` }
    // One request carries the whole file, so there is no fraction to report.
    report('upload')
    const { body: upload } = await retry(signal, async () => {
      const { body: at } = await api(`${GRAPH}/${session.id}`, { headers: authorization, signal })
      const offset = Number(at.file_offset ?? 0)
      return api(`${GRAPH}/${session.id}`, { method: 'POST', headers: { ...authorization, file_offset: String(offset) }, body: blob.slice(offset), signal })
    })
    commit()
    report('posting')
    const form = new FormData()
    form.set('access_token', page.token)
    if (post.title) form.set('title', post.title)
    form.set('description', post.text)
    form.set('fbuploader_video_file_chunk', String(upload.h))
    const { body } = await api(`${GRAPH}/${encodeURIComponent(page.id)}/videos`, { method: 'POST', body: form, signal })
    return { url: `https://www.facebook.com/${encodeURIComponent(String(body.id))}` }
  }

  async function postX({ post, blob, type, signal, report, commit }: Upload): Promise<SocialPostResult> {
    const { data: media } = (await postJson(`${X}/media/upload/initialize`, await accessToken('x'),
      { media_type: type, total_bytes: blob.size, media_category: 'tweet_video' }, signal)).body
    const id = encodeURIComponent(String(media.id))
    const chunk = 4 * MIB
    for (let i = 0; i * chunk < blob.size; i++) {
      report('upload', i * chunk / blob.size)
      await retry(signal, async () => {
        const form = new FormData()
        form.set('segment_index', String(i))
        form.set('media', blob.slice(i * chunk, (i + 1) * chunk), 'chunk')
        return api(`${X}/media/upload/${id}/append`, { method: 'POST', headers: bearer(await accessToken('x')), body: form, signal })
      })
    }
    report('processing')
    let info = (await api(`${X}/media/upload/${id}/finalize`, { method: 'POST', headers: bearer(await accessToken('x')), signal })).body.data?.processing_info
    for (const until = Date.now() + PROCESSING_TIMEOUT_MS; info && info.state !== 'succeeded';) {
      if (info.state === 'failed') throw new Error(`X could not process the video: ${info.error?.message ?? 'no reason given'}`)
      if (Date.now() > until) throw new Error('X took too long to process the video')
      await sleep((info.check_after_secs ?? 5) * 1000, signal)
      info = (await retry(signal, async () => api(`${X}/media/upload?command=STATUS&media_id=${id}`, { headers: bearer(await accessToken('x')), signal }))).body.data?.processing_info
    }
    commit()
    report('posting')
    const { data } = (await postJson(`${X}/tweets`, await accessToken('x'), { text: post.text, media: { media_ids: [String(media.id)] } }, signal)).body
    return { url: `https://x.com/i/status/${encodeURIComponent(String(data.id))}` }
  }

  const POST: Record<SocialNetwork, (u: Upload) => Promise<SocialPostResult>> =
    { youtube: postYoutube, tiktok: postTiktok, facebook: postFacebook, x: postX }

  async function post(args: SocialPostRequest): Promise<SocialPostResult> {
    const n = assertNetwork(args.network)
    const file = deps.exportedFile(args.jobId)
    const type = socialFileType(n, file)
    if (!type) throw new Error(`This network does not take ${path.extname(file) || 'this kind of'} files`)
    if (n === 'youtube' && !args.title.trim()) throw new Error('YouTube needs a title')
    if ((n === 'youtube' || n === 'tiktok') && !args.privacy) throw new Error('Choose who can see the video')
    return exclusive(n, async (signal, commit) => POST[n]({
      post: args, blob: await openAsBlob(file), type, name: path.basename(file), signal, commit,
      report: (phase, progress) => deps.emit(SOCIAL_PROGRESS, { network: n, phase, ...(progress === undefined ? {} : { progress }) } satisfies SocialProgress),
    }))
  }

  return {
    /// Read without the keyring, so opening Settings raises no system prompt.
    status: (): SocialStatus => Object.fromEntries(SOCIAL_NETWORKS.map(n =>
      [n, { configured: deps.keys.has(appTag(n)), connected: deps.keys.has(sessionTag(n)) }])) as SocialStatus,
    connect, disconnect, target, post,
    cancel(n: SocialNetwork): void {
      const entry = running.get(n)
      if (entry && !entry.committed) entry.abort.abort(new Error('Cancelled'))
    },
  }
}
