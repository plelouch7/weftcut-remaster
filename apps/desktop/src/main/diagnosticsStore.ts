import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { zipSync, strToU8 } from 'fflate'
import type { DiagnosticIncident } from '../shared/diagnostics'
import { KEEP_SESSIONS, MAX_LOG_BYTES, MAX_PENDING_BYTES } from '../shared/tuning'
import { nodeAtomicWriteIo, writeFileAtomic } from './atomicWrite'

/** Best-effort redaction, applied BEFORE disk as well as on export. Free-form
 * error text still needs human review before being attached to a public issue. */
export function redactDiagnosticText(value: string): string {
  return value.slice(0, 16_384)
    .replace(/\b(Bearer|Basic)\s+[^\s,"'}]+/gi, '$1 [redacted]')
    .replace(/\b(?:set-)?cookie\s*:[^\r\n]*/gi, 'Cookie: [redacted]')
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_)[a-zA-Z0-9_-]{8,}/g, '[redacted]')
    .replace(/(["']?(?:api[_-]?key|token|password|secret|authorization)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}"']+)/gi, '$1[redacted]')
    .replace(/\bhttps?:\/\/[^\s<>"']+/gi, '[url]')
    .replace(/(?:[a-z]:[\\/]|\\\\)[^\r\n<>"'|]*/gi, '[path]')
    .replace(/(?:file:\/\/)?\/(?:[^/\r\n<>"':]+\/)+[^\r\n<>"']*/g, '[path]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email]')
}

/** A gone child process as the log keeps it. `serviceName` and `name` say
 * which one went: a bare `Utility` names no process. */
export function childGoneMessage(details: {
  type: string; reason: string; exitCode: number; serviceName?: string | undefined; name?: string | undefined
}): string {
  const { type, reason, exitCode, serviceName, name } = details
  return JSON.stringify({ type, reason, exitCode, serviceName, name })
}

/** A gone renderer as the log keeps it. `renderer` is `editor` for the main
 * window, else the WebContents type (the Motif capture host is `offscreen`);
 * `scheme` tells offscreen pages apart (`motif` is the capture host). Never
 * the URL itself: it can carry a private path. */
export function rendererGoneMessage(details: { reason: string; exitCode: number }, renderer: string, url: string): string {
  let scheme = ''
  try { scheme = new URL(url).protocol.replace(/:$/, '') } catch { /* No committed URL yet. */ }
  return JSON.stringify({ reason: details.reason, exitCode: details.exitCode, renderer, scheme })
}

interface SessionState {
  id: string
  pid: number
  startedAt: string
  version: string
  closed: boolean
  failed: boolean
  acknowledged: boolean
}

/** `readEarlierSessions` of `@weftcut/core`: what the other sessions under
 *  `root` hold, after pruning them to `keep` ended ones. */
export type ReadEarlierSessions = (root: string, current: string, version: string, keep: number) => Promise<{
  previousAppVersion?: string | null
  /** The newest failed or unfinished session's id, dismissed or not. */
  evidence?: string | null
  /** `session.json` texts of those not dismissed, newest first. */
  unacknowledged: string[]
}>

export class DiagnosticsStore {
  private readonly state: SessionState
  private readonly sessionDir: string
  private pending = ''
  private logBytes = 0
  private previousStates: SessionState[] = []
  private timer: ReturnType<typeof setInterval>
  private writable = true
  private previousEvidence: string | null = null
  /** Settled once `previous` and `previousAppVersion` tell of earlier
   *  sessions; never rejects. */
  readonly earlier: Promise<void>
  previous: DiagnosticIncident | null = null
  /** The last different build, including clean exits. An interrupted first
   *  launch of the current build must not hide the upgrade it came from. */
  previousAppVersion?: string

  constructor(private readonly root: string, version: string, readEarlier: ReadEarlierSessions) {
    this.state = { id: `${Date.now()}-${randomUUID()}`, pid: process.pid, startedAt: new Date().toISOString(),
      version, closed: false, failed: false, acknowledged: false }
    this.sessionDir = path.join(root, this.state.id)
    fs.mkdirSync(this.sessionDir, { recursive: true })
    this.saveState()
    // Small bounded batches, no per-frame writes; sync flush also works during fatal exit.
    this.timer = setInterval(() => this.flush(), 2000)
    this.timer.unref()
    this.earlier = this.readEarlierSessions(readEarlier).catch(() => { /* Best effort: reports none. */ })
  }

  private async readEarlierSessions(readEarlier: ReadEarlierSessions): Promise<void> {
    const found = await readEarlier(this.root, this.state.id, this.state.version, KEEP_SESSIONS - 1)
    this.previousStates = found.unacknowledged.map(text => JSON.parse(text) as SessionState)
    this.previousEvidence = found.evidence ?? null
    if (found.previousAppVersion) this.previousAppVersion = found.previousAppVersion
    const latest = this.previousStates[0]
    this.previous = latest ? { id: latest.id, startedAt: latest.startedAt, version: latest.version,
      reason: latest.failed ? 'process-failure' : 'unclean-exit' } : null
  }

  get available(): boolean { return this.writable }

  setEnvironment(environment: Record<string, unknown>): void {
    try { fs.writeFileSync(path.join(this.sessionDir, 'environment.json'), JSON.stringify(environment, null, 2)) }
    catch { this.writable = false }
  }

  private saveState(): void {
    try { writeFileAtomic(nodeAtomicWriteIo, path.join(this.sessionDir, 'session.json'), JSON.stringify(this.state)) }
    catch { this.writable = false }
  }

  record(kind: string, message: string): void {
    this.append(kind, message, false)
  }

  private append(kind: string, message: string, failure: boolean): void {
    if (!this.writable) return
    const line = JSON.stringify({ at: new Date().toISOString(), kind: kind.slice(0, 64),
      message: redactDiagnosticText(message).slice(0, 4096), ...(failure ? { failure: true } : {}) }) + '\n'
    // Drop excess chatter until the next flush instead of blocking on a log storm.
    if (Buffer.byteLength(this.pending) + Buffer.byteLength(line) <= MAX_PENDING_BYTES) this.pending += line
  }

  /** Marks the session failed. Its log line carries `failure: true`, so the
   * line that raised the next start's notice can be found among the chatter. */
  failure(kind: string, message: string): void {
    this.flush()
    this.append(kind, message, true)
    this.state.failed = true
    this.saveState()
    this.flush()
  }

  flush(): void {
    if (!this.pending || !this.writable) return
    try {
      const file = path.join(this.sessionDir, 'events.jsonl')
      if (this.logBytes + Buffer.byteLength(this.pending) > MAX_LOG_BYTES) {
        fs.rmSync(path.join(this.sessionDir, 'events.previous.jsonl'), { force: true })
        fs.renameSync(file, path.join(this.sessionDir, 'events.previous.jsonl'))
        this.logBytes = 0
      }
      fs.appendFileSync(file, this.pending)
      this.logBytes += Buffer.byteLength(this.pending)
    } catch { this.writable = false }
    this.pending = ''
  }

  dismissPrevious(): void {
    for (const s of this.previousStates) {
      s.acknowledged = true
      writeFileAtomic(nodeAtomicWriteIo, path.join(this.root, s.id, 'session.json'), JSON.stringify(s))
    }
    this.previousStates = []
  }

  close(clean: boolean): void {
    clearInterval(this.timer)
    this.flush()
    this.state.closed = clean
    this.saveState()
  }

  bundle(environment: Record<string, unknown>): Uint8Array {
    this.flush()
    if (!this.writable) throw new Error('Diagnostic storage is unavailable')
    const files: Record<string, Uint8Array> = {
      'README.txt': strToU8('WeftCut diagnostics\nReview these files before attaching this ZIP to a PUBLIC GitHub issue.\nNo project files, media, settings, credential stores or memory dumps are read.\nKnown paths, URLs and credential patterns are redacted, but free-form errors can still contain private text.\nLogs are bounded and may be incomplete after abrupt termination.\n'),
      'environment.json': strToU8(JSON.stringify(environment, null, 2)),
    }
    // A still-pending notice can precede a newer, already acknowledged failure
    // when two instances ran concurrently. Export the notice's actual evidence.
    const evidence = this.previous?.id ?? this.previousEvidence
    const ids = [this.state.id, ...(evidence ? [evidence] : [])]
    for (const [index, id] of ids.entries()) {
      const prefix = index === 0 ? 'current' : 'previous'
      for (const name of ['session.json', 'environment.json', 'events.previous.jsonl', 'events.jsonl']) {
        const file = path.join(this.root, id, name)
        try {
          if (fs.lstatSync(file).isSymbolicLink() || fs.statSync(file).size > MAX_LOG_BYTES) continue
          files[`${prefix}/${name}`] = strToU8(fs.readFileSync(file, 'utf8'))
        } catch { /* No events yet, or previous session was pruned/unreadable. */ }
      }
    }
    // STORE: bounded input, no CPU-heavy compression on the editor main thread.
    return zipSync(files, { level: 0 })
  }
}
