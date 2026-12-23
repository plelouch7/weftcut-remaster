// What the Rust side of social posting (native/src/social.rs) asks of this
// process: the encrypted keys, the browser, the renderer's events and the file
// an export job wrote.
import { createRequire } from 'node:module'
import path from 'node:path'
import {
  SOCIAL_NETWORKS, socialFileType, socialRedirectUri,
  type SocialConnectRequest, type SocialNetwork, type SocialPostRequest, type SocialPostResult,
  type SocialStatus, type SocialTarget,
} from '../shared/social'

type Core = Pick<typeof import('@weftcut/core'), 'Social'>

export interface SocialDeps {
  keys: { load(): Record<string, string>; set(tag: string, value: string): void; has(tag: string): boolean }
  /// The file a completed export job wrote. Throws for any other job.
  exportedFile(jobId: string): string
  openUrl(url: string): Promise<void>
  emit(event: string, payload: unknown): void
}

export function assertNetwork(value: unknown): SocialNetwork {
  if (!SOCIAL_NETWORKS.includes(value as SocialNetwork)) throw new Error('Unknown social network')
  return value as SocialNetwork
}

export function createSocial(deps: SocialDeps, core: Core = createRequire(import.meta.url)('@weftcut/core') as Core) {
  // Async, all of them: Rust reads a failure's message from the rejection.
  const social = new core.Social(
    async tag => deps.keys.load()[tag] ?? null,
    async (tag, value) => { deps.keys.set(tag, value) },
    async url => { await deps.openUrl(url) },
    async (event, payload) => { deps.emit(event, JSON.parse(payload)) },
  )
  return {
    /// Read without the keyring, so opening Settings raises no system prompt.
    /// The tags are twins of `app_tag` and `session_tag` in native/src/social.rs.
    status: (): SocialStatus => Object.fromEntries(SOCIAL_NETWORKS.map(n =>
      [n, { configured: deps.keys.has(`social-app:${n}`), connected: deps.keys.has(`social-session:${n}`) }])) as SocialStatus,
    async connect(args: SocialConnectRequest): Promise<void> {
      const n = assertNetwork(args.network)
      await social.connect(n, socialRedirectUri(n), args.clientId, args.clientSecret)
    },
    disconnect: (n: SocialNetwork, forget: boolean): Promise<void> => social.disconnect(n, forget),
    target: async (n: SocialNetwork): Promise<SocialTarget> => JSON.parse(await social.target(n)) as SocialTarget,
    async post(args: SocialPostRequest): Promise<SocialPostResult> {
      const n = assertNetwork(args.network)
      const file = deps.exportedFile(args.jobId)
      const type = socialFileType(n, file)
      if (!type) throw new Error(`This network does not take ${path.extname(file) || 'this kind of'} files`)
      return JSON.parse(await social.post(JSON.stringify(args), file, type)) as SocialPostResult
    },
    cancel: (n: SocialNetwork): void => social.cancel(n),
  }
}
