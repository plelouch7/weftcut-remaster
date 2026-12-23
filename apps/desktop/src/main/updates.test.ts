import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tempDir } from './testing/tempDir'
import { createUpdates, githubReleases, type Release, type UpdateSource } from './updates'

const RELEASE: Release = { version: '0.2.0', url: 'https://example.test/setup.exe', size: 3, sha256: '' }
beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

function setup(overrides: Partial<Parameters<typeof createUpdates>[1]> = {}) {
  const source = {
    latest: vi.fn<UpdateSource['latest']>(async () => RELEASE),
    download: vi.fn<UpdateSource['download']>(async () => 'setup.exe'),
  }
  const lifecycle = { installOnQuit: () => true, prepareRestart: vi.fn(async () => {}), quit: vi.fn(), install: vi.fn(), ...overrides }
  return { source, lifecycle, updates: createUpdates(source, lifecycle) }
}
const untilStopped: UpdateSource['download'] = (_release, signal) =>
  new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))))

describe('application updates', () => {
  it('are off without a source', async () => {
    const { lifecycle } = setup()
    const updates = createUpdates(null, lifecycle)
    updates.start()
    await updates.check()
    expect(updates.status()).toEqual({ phase: 'disabled' })
  })

  it('download by themselves and install once, at an ordinary exit only', async () => {
    const { source, lifecycle, updates } = setup()
    const first = updates.check()
    expect(updates.check()).toBe(first)
    await first
    expect(updates.status()).toEqual({ phase: 'ready', version: '0.2.0' })
    await updates.check()
    expect(source.latest).toHaveBeenCalledOnce()
    updates.installOnQuit(1)
    expect(lifecycle.install).not.toHaveBeenCalled()
    updates.installOnQuit(0)
    updates.installOnQuit(0)
    expect(lifecycle.install).toHaveBeenCalledExactlyOnceWith('setup.exe', false)
  })

  it('with automatic updates off, wait for the user, then save, quit, install and reopen', async () => {
    const { source, lifecycle, updates } = setup({ installOnQuit: () => false })
    await updates.check()
    expect(updates.status()).toEqual({ phase: 'available', version: '0.2.0' })
    expect(source.download).not.toHaveBeenCalled()
    expect(await updates.restart()).toBe('not-ready')
    expect(await updates.download()).toBe('ready')
    expect(await updates.restart()).toBe('restarting')
    expect(lifecycle.prepareRestart).toHaveBeenCalledWith('0.2.0')
    expect(lifecycle.quit).toHaveBeenCalledOnce()
    expect(lifecycle.install).not.toHaveBeenCalled()
    updates.installOnQuit(0)
    expect(lifecycle.install).toHaveBeenCalledExactlyOnceWith('setup.exe', true)
  })

  it('keep the app open when the project cannot be saved', async () => {
    const { lifecycle, updates } = setup({ prepareRestart: vi.fn().mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(undefined) })
    await updates.check()
    expect(await updates.restart()).toBe('save-failed')
    expect(lifecycle.quit).not.toHaveBeenCalled()
    expect(await updates.restart()).toBe('restarting')
  })

  it('can be tried again after a failed check or download', async () => {
    const { source, updates } = setup()
    source.latest.mockRejectedValueOnce(new Error('offline'))
    await updates.check()
    expect(updates.status()).toEqual({ phase: 'error' })
    source.download.mockRejectedValueOnce(new Error('offline'))
    await updates.check()
    expect(updates.status()).toEqual({ phase: 'error', version: '0.2.0' })
    expect(await updates.download()).toBe('ready')
  })

  it('stop an unattended download when the preference is turned off, never one the user asked for', async () => {
    let on = true
    const { source, updates } = setup({ installOnQuit: () => on })
    source.download.mockImplementation(untilStopped)
    const check = updates.check()
    await vi.waitFor(() => expect(source.download).toHaveBeenCalledOnce())
    on = false
    updates.preferenceChanged()
    await check
    expect(updates.status().phase).toBe('available')
    void updates.download()
    updates.preferenceChanged()
    expect(source.download.mock.calls[1]![1].aborted).toBe(false)
  })

  it('leave a skipped version alone until it is no longer skipped', async () => {
    let skipped: string | undefined = '0.2.0'
    const { source, lifecycle, updates } = setup({ skippedVersion: () => skipped })
    await updates.check()
    expect(source.download).not.toHaveBeenCalled()
    skipped = undefined
    updates.preferenceChanged()
    await vi.waitFor(() => expect(updates.status().phase).toBe('ready'))
    skipped = '0.2.0'
    updates.installOnQuit(0)
    expect(lifecycle.install).not.toHaveBeenCalled()
  })
})

describe('GitHub releases', () => {
  const bytes = Buffer.from('new')
  const good = createHash('sha256').update(bytes).digest('hex')
  const reply = (tag: string, digest: string | null) => new Response(JSON.stringify({
    tag_name: tag, assets: [{ name: 'WeftCut-win-x64.exe', size: bytes.length, digest, browser_download_url: RELEASE.url }],
  }))
  const source = (get: () => Response) =>
    githubReleases({ repository: 'example/app', version: '0.10.0', dir: path.join(tempDir('weftcut-updates-'), 'updates'), get: async () => get() })

  it.each([['v0.9.9', false], ['v0.10.0', false], ['v0.10.1', true], ['nightly', false]])('%s newer than 0.10.0: %s', async (tag, offered) => {
    expect(await source(() => reply(tag, `sha256:${good}`)).latest() !== null).toBe(offered)
  })
  it('offers nothing before the first release, and refuses one without a checksum', async () => {
    expect(await source(() => new Response('', { status: 404 })).latest()).toBeNull()
    await expect(source(() => reply('v1.0.0', null)).latest()).rejects.toThrow('checksum')
  })
  it('keeps an installer only when it matches its checksum', async () => {
    const releases = source(() => new Response(bytes))
    const signal = new AbortController().signal
    const file = await releases.download({ ...RELEASE, sha256: good }, signal, () => {})
    expect(fs.readFileSync(file)).toEqual(bytes)
    await expect(releases.download({ ...RELEASE, sha256: '0'.repeat(64) }, signal, () => {})).rejects.toThrow('checksum')
    expect(fs.existsSync(file)).toBe(false)
  })
})
