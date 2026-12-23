import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { UpdateDownloadResult, UpdateRestartResult, UpdateStatus } from '../shared/updates.js'

/**
 * The GitHub repository, `owner/name`, whose releases update this app; null
 * turns updates off. It must publish the Tauri installer: the releases of
 * WeftCut/WeftCut before the change of shell (ADR 0207) hold another
 * application's, which would replace this one.
 */
export const UPDATE_REPOSITORY: string | null = null
/** The one asset of a release (scripts/release.mjs INSTALLER). */
const INSTALLER = 'WeftCut-win-x64.exe'

export interface Release { version: string; url: string; size: number; sha256: string }
export interface UpdateSource {
  /** The newest release when it is newer than the running app, else null. */
  latest(): Promise<Release | null>
  /** Resolves with the checked installer's path. */
  download(release: Release, signal: AbortSignal, onPercent: (percent: number) => void): Promise<string>
}

const newer = (a: string, b: string): boolean => a.localeCompare(b, 'en', { numeric: true }) > 0

export function githubReleases({ repository, version, dir, get = fetch }: {
  repository: string; version: string; dir: string; get?: typeof fetch
}): UpdateSource {
  return {
    async latest() {
      const reply = await get(`https://api.github.com/repos/${repository}/releases/latest`, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'WeftCut' }, signal: AbortSignal.timeout(30_000),
      })
      if (reply.status === 404) return null // nothing published yet
      if (!reply.ok) throw new Error(`Update check failed: HTTP ${reply.status}`)
      const release = await reply.json() as { tag_name: string; assets: { name: string; size: number; digest?: string | null; browser_download_url: string }[] }
      const found = /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1]
      if (!found || !newer(found, version)) return null
      const asset = release.assets.find(({ name }) => name === INSTALLER)
      const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset?.digest ?? '')?.[1]
      if (!asset || !sha256) throw new Error(`Release ${found} has no ${INSTALLER} with a checksum`)
      return { version: found, url: asset.browser_download_url, size: asset.size, sha256 }
    },
    async download({ version: found, url, size, sha256 }, signal, onPercent) {
      const file = path.join(dir, `WeftCut-${found}.exe`)
      // An earlier version's installer, or one a stopped download left short.
      await fs.promises.rm(dir, { recursive: true, force: true })
      await fs.promises.mkdir(dir, { recursive: true })
      const reply = await get(url, { headers: { 'user-agent': 'WeftCut' }, signal })
      if (!reply.ok || !reply.body) throw new Error(`Update download failed: HTTP ${reply.status}`)
      const hash = createHash('sha256')
      let received = 0
      await pipeline(Readable.fromWeb(reply.body as Parameters<typeof Readable.fromWeb>[0]), new Transform({
        transform(chunk: Buffer, _encoding, done) {
          hash.update(chunk)
          received += chunk.length
          onPercent(Math.min(100, Math.round(100 * received / size)))
          done(null, chunk)
        },
      }), fs.createWriteStream(file), { signal })
      if (hash.digest('hex') !== sha256) {
        await fs.promises.rm(file, { force: true })
        throw new Error(`Update ${found} does not match its checksum`)
      }
      return file
    },
  }
}

/** Runs the installer with a progress page and no questions; it starts the new
 *  version afterwards when `reopen`. */
export function runInstaller(file: string, reopen: boolean): void {
  spawn(file, ['/P', '/UPDATE', ...(reopen ? ['/R'] : [])], { detached: true, stdio: 'ignore' })
    .on('error', error => console.warn('[updates]', error)).unref()
}

export function createUpdates(source: UpdateSource | null, lifecycle: {
  installOnQuit: () => boolean
  skippedVersion?: () => string | undefined
  prepareRestart: (version: string) => Promise<void>
  quit: () => void
  install: (file: string, reopen: boolean) => void
}) {
  let status: UpdateStatus = { phase: source ? 'idle' : 'disabled' }
  let release: Release | null = null
  let installer: string | null = null
  let checking: Promise<void> | null = null
  let downloading: { done: Promise<boolean>; stop: AbortController; auto: boolean } | null = null
  let restarting: Promise<UpdateRestartResult> | null = null
  let startup: ReturnType<typeof setTimeout> | undefined
  let interval: ReturnType<typeof setInterval> | undefined
  // A skipped release is still offered to a manual check; only the unattended
  // download and install step aside for it.
  const unattended = () => lifecycle.installOnQuit() && (!release || lifecycle.skippedVersion?.() !== release.version)

  function download(auto = false): Promise<boolean> {
    if (downloading) {
      downloading.auto &&= auto
      return downloading.done
    }
    if (!source || !release || !['available', 'error'].includes(status.phase)) return Promise.resolve(false)
    const wanted = release
    const stop = new AbortController()
    status = { phase: 'downloading', version: wanted.version, percent: 0 }
    const done = source.download(wanted, stop.signal, percent => {
      status = { phase: 'downloading', version: wanted.version, percent }
    }).then(file => {
      installer = file
      status = { phase: 'ready', version: wanted.version }
      return true
    }, error => {
      if (!stop.signal.aborted) console.warn('[updates]', error)
      status = { phase: stop.signal.aborted ? 'available' : 'error', version: wanted.version }
      return false
    }).finally(() => {
      downloading = null
      // Turned back on while the download was stopping.
      if (stop.signal.aborted && unattended()) void download(true)
    })
    downloading = { done, stop, auto }
    return done
  }

  function check(): Promise<void> {
    if (checking) return checking
    if (!source || ['downloading', 'ready', 'restarting'].includes(status.phase)) return Promise.resolve()
    status = { phase: 'checking' }
    checking = (async () => {
      try {
        release = await source.latest()
        status = release ? { phase: 'available', version: release.version } : { phase: 'current' }
        if (release && unattended()) await download(true)
      } catch (error) {
        console.warn('[updates]', error)
        status = { phase: 'error' }
      }
    })().finally(() => { checking = null })
    return checking
  }

  return {
    status: (): UpdateStatus => ({ ...status }),
    check,
    preferenceChanged() {
      if (!unattended() && downloading?.auto) downloading.stop.abort()
      else if (unattended() && status.phase === 'available') void download(true)
    },
    async download(): Promise<UpdateDownloadResult> {
      if (status.phase === 'ready') return 'ready'
      if (!release || !['available', 'error', 'downloading'].includes(status.phase)) return 'not-ready'
      return await download() ? 'ready' : 'download-failed'
    },
    restart(): Promise<UpdateRestartResult> {
      if (restarting) return restarting
      if (status.phase !== 'ready' || !status.version) return Promise.resolve('not-ready')
      const ready = status
      status = { ...ready, phase: 'restarting' }
      restarting = (async (): Promise<UpdateRestartResult> => {
        try {
          await lifecycle.prepareRestart(ready.version!)
          lifecycle.quit()
          return 'restarting'
        } catch (error) {
          console.warn('[updates] restart preparation failed', error)
          status = ready
          return 'save-failed'
        } finally {
          restarting = null
        }
      })()
      return restarting
    },
    /** For the app's final `quit` event, once everything is saved. */
    installOnQuit(exitCode: number) {
      const file = installer
      const reopen = status.phase === 'restarting'
      if (!file || exitCode !== 0 || !(reopen || unattended())) return
      installer = null
      lifecycle.install(file, reopen)
    },
    start() {
      if (!source || startup) return
      startup = setTimeout(() => { void check() }, 5_000)
      interval = setInterval(() => { void check() }, 6 * 60 * 60 * 1000)
      startup.unref()
      interval.unref()
    },
    stop() {
      clearTimeout(startup)
      clearInterval(interval)
      downloading?.stop.abort()
    },
  }
}
