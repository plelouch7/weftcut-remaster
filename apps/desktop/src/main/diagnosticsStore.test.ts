import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { unzipSync, strFromU8 } from 'fflate'
import { afterEach, expect, it, vi } from 'vitest'
import { childGoneMessage, DiagnosticsStore, redactDiagnosticText, rendererGoneMessage, type ReadEarlierSessions } from './diagnosticsStore'
import { KEEP_SESSIONS, MAX_LOG_BYTES, MAX_PENDING_BYTES } from '../shared/tuning'
import { errno } from './state/__tests__/fixtures/memAtomicIo'

const roots: string[] = []
const stores: DiagnosticsStore[] = []
const root = () => { const p = fs.mkdtempSync(path.join(os.tmpdir(), 'weftcut-diagnostics-')); roots.push(p); return p }
/** Stands in for the native reader (native/src/diagnostic_sessions.rs, which
 *  judges and prunes): every other session is ended and unfinished. */
const allUnfinished: ReadEarlierSessions = async (dir, current) => {
  const ids = fs.readdirSync(dir).filter(id => id !== current).sort().reverse()
  return { evidence: ids[0], unacknowledged: ids.map(id => fs.readFileSync(path.join(dir, id, 'session.json'), 'utf8')) }
}
const none: ReadEarlierSessions = async () => ({ unacknowledged: [] })
const start = (dir: string, readEarlier = none) => {
  const s = new DiagnosticsStore(dir, '1.2.3', readEarlier); stores.push(s); return s
}
afterEach(() => {
  stores.splice(0).forEach(s => s.close(true))
  roots.splice(0).forEach(p => fs.rmSync(p, { recursive: true, force: true }))
})

it('asks for the other sessions only, once its own marker is written, and tells what they hold', async () => {
  const dir = root()
  const asked: unknown[] = []
  const s = start(dir, async (at, current, version, keep) => {
    asked.push([at, version, keep], JSON.parse(fs.readFileSync(path.join(at, current, 'session.json'), 'utf8')).closed)
    return { previousAppVersion: '1.2.2', evidence: null, unacknowledged: [] }
  })
  await s.earlier
  expect(asked).toEqual([[dir, '1.2.3', KEEP_SESSIONS - 1], false])
  expect(s.previousAppVersion).toBe('1.2.2')
  expect(s.previous).toBeNull()
})

it('a reader that fails reports no earlier session and keeps recording', async () => {
  const s = start(root(), () => Promise.reject(new Error('no addon')))
  await s.earlier
  expect(s.previous).toBeNull()
  expect(s.available).toBe(true)
})

it('reports an unfinished session with its evidence, and acknowledges it on disk', async () => {
  const dir = root(), a = start(dir)
  a.setEnvironment({ app: '1.2.3', gpu: 'synthetic GPU' })
  a.record('resources', 'waiting=3 available=256'); a.close(false)
  const marker = path.join(dir, fs.readdirSync(dir)[0]!, 'session.json')
  const b = start(dir, allUnfinished)
  await b.earlier
  expect(b.previous).toMatchObject({ version: '1.2.3', reason: 'unclean-exit' })
  const files = unzipSync(b.bundle({ app: '1.2.4' }))
  expect(strFromU8(files['previous/events.jsonl']!)).toContain('waiting=3')
  expect(JSON.parse(strFromU8(files['previous/environment.json']!)).gpu).toBe('synthetic GPU')
  const before = JSON.parse(fs.readFileSync(marker, 'utf8'))
  b.dismissPrevious()
  expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toEqual({ ...before, acknowledged: true })
})

it('a process failure outlives a clean quit', async () => {
  const dir = root(), a = start(dir)
  a.failure('render-process-gone', 'reason=oom'); a.close(true)
  const b = start(dir, allUnfinished)
  await b.earlier
  expect(b.previous?.reason).toBe('process-failure')
})

it('exports the newest failure when none is pending, and the pending one before it', async () => {
  const dir = root()
  start(dir).close(false); start(dir).close(false)
  const [newer, older] = fs.readdirSync(dir).sort().reverse()
  const exported = async (pending: string[]) => {
    const s = start(dir, async () => ({ evidence: newer!,
      unacknowledged: pending.map(id => fs.readFileSync(path.join(dir, id, 'session.json'), 'utf8')) }))
    await s.earlier
    return JSON.parse(strFromU8(unzipSync(s.bundle({}))['previous/session.json']!)).id
  }
  expect(await exported([])).toBe(newer)
  expect(await exported([older!])).toBe(older)
})

it('a failure line names the process that went, and is told apart from ordinary log lines', () => {
  const s = start(root())
  s.record('main:log', 'chatter')
  s.failure('child-process-gone', childGoneMessage({
    type: 'Utility', reason: 'killed', exitCode: 15, serviceName: 'Synthetic service', name: 'Synthetic name',
  }))
  s.failure('render-process-gone', rendererGoneMessage({ reason: 'crashed', exitCode: 11 }, 'offscreen', 'motif://host/private/page.html'))
  const lines = strFromU8(unzipSync(s.bundle({}))['current/events.jsonl']!).trim().split('\n').map(l => JSON.parse(l))
  const failures = lines.filter(l => l.failure === true)
  expect(failures.map(l => l.kind)).toEqual(['child-process-gone', 'render-process-gone'])
  expect(lines.find(l => l.kind === 'main:log')).not.toHaveProperty('failure')
  expect(JSON.parse(failures[0].message)).toEqual({
    type: 'Utility', reason: 'killed', exitCode: 15, serviceName: 'Synthetic service', name: 'Synthetic name',
  })
  // The scheme tells the Motif capture host from other offscreen pages; the URL's path stays out.
  expect(JSON.parse(failures[1].message)).toEqual({ reason: 'crashed', exitCode: 11, renderer: 'offscreen', scheme: 'motif' })
})

it('a marker save another process blocks keeps the previous marker whole and leaves no temp beside it', () => {
  const dir = root(), s = start(dir)
  const session = path.join(dir, fs.readdirSync(dir)[0]!)
  const blocked = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw errno('EPERM') })
  try { s.close(true) } finally { blocked.mockRestore() }
  expect(fs.readdirSync(session)).toEqual(['session.json'])
  // The clean quit never reached the marker, so the next start reports the session.
  expect(JSON.parse(fs.readFileSync(path.join(session, 'session.json'), 'utf8')).closed).toBe(false)
})

it('a dismissal that fails part-way through writing keeps the previous marker whole', async () => {
  const dir = root(), a = start(dir); a.close(false)
  const marker = path.join(dir, fs.readdirSync(dir)[0]!, 'session.json')
  const before = fs.readFileSync(marker, 'utf8')
  const b = start(dir, allUnfinished)
  await b.earlier
  const write = fs.writeFileSync
  // A full device: half the text reaches the file, then the write fails.
  const full = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data) => {
    write(file, String(data).slice(0, String(data).length >> 1))
    throw errno('ENOSPC')
  })
  try { expect(() => b.dismissPrevious()).toThrow('ENOSPC') } finally { full.mockRestore() }
  // So the next start still reports the first session.
  expect(fs.readFileSync(marker, 'utf8')).toBe(before)
})

it('redacts common credentials, private paths, URLs and email addresses before persistence', () => {
  const s = start(root())
  const secret = String.raw`Bearer abcd1234 api_key="two secret words" C:\Users\Synthetic\private.mp4`
  s.record('error', secret)
  s.record('error', 'failed /home/synthetic/private.mp4 https://user:pass@example.org/api?token=hidden synthetic@example.org ghp_0123456789abcdefgh')
  const files = unzipSync(s.bundle({ app: '1.2.3' }))
  const logs = strFromU8(files['current/events.jsonl']!)
  for (const privateText of ['abcd1234', 'two secret words', 'private.mp4', 'user:pass', 'hidden', 'synthetic@example.org', 'ghp_0123456789abcdefgh']) {
    expect(logs).not.toContain(privateText)
  }
  expect(logs).toContain('[redacted]')
  expect(redactDiagnosticText('password=secret123 token: "two words"')).not.toMatch(/secret123|two words/)
  expect(redactDiagnosticText('failed /Volumes/Private Disk/My Secret/video.mov')).not.toContain('My Secret')
  expect(redactDiagnosticText('Basic c2VjcmV0')).not.toContain('c2VjcmV0')
})

it('bounds log storms and rotates disk logs', () => {
  const s = start(root())
  // A storm: each flush is offered four times what one may append.
  const message = 'x'.repeat(4000)
  const storm = () => {
    for (let i = 0; i < Math.ceil((4 * MAX_PENDING_BYTES) / message.length); i++) s.record('chatter', message)
    s.flush()
  }
  storm()
  const first = unzipSync(s.bundle({ app: '1.2.3' }))['current/events.jsonl']!.length
  expect(first).toBeGreaterThan(0)
  expect(first).toBeLessThanOrEqual(MAX_PENDING_BYTES)
  // Enough storms to fill the log twice over, so it rotates.
  for (let batch = 0; batch < Math.ceil((2 * MAX_LOG_BYTES) / first); batch++) storm()
  const files = unzipSync(s.bundle({ app: '1.2.3' }))
  expect(files['current/events.previous.jsonl']).toBeDefined()
  expect(files['current/events.jsonl']!.length).toBeLessThanOrEqual(MAX_LOG_BYTES)
  expect(files['current/events.previous.jsonl']!.length).toBeLessThanOrEqual(MAX_LOG_BYTES)
})

it('reports storage failure without throwing into the application', () => {
  const dir = root(), s = start(dir)
  // Simulate a removed/unavailable log directory.
  fs.rmSync(dir, { recursive: true, force: true })
  s.record('error', 'example'); expect(() => s.flush()).not.toThrow()
  expect(s.available).toBe(false)
  expect(() => s.bundle({})).toThrow('unavailable')
})
