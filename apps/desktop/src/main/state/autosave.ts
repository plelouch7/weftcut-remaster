// apps/desktop/src/main/state/autosave.ts
//
// Auto-save subscriber + periodic Backups/ snapshots. Per docs/data-model.md the
// workspace is the truth: every actor commit lands on disk as project.wcpr, no
// explicit Save. This module decides *when* to write: after a quiet window, and
// no later than the project's autosave interval under a steady stream of edits,
// and when a failing write has gone on long enough to tell the user
// (`onSaveState`; shared/save-status.ts).
// Serialization belongs to persistence.ts, the crash-safe replacement of a forced
// save to the injected `AutosaveFs.writeFile` (atomicWrite.ts in production). Pure +
// injected (fs / clock / timer / workspace-dir) so the cadence and gc are
// deterministic in tests. Wired by ts-actor-host: subscribed at backend
// bring-up; project_save → forceFlush.
import type { ActorHandle, ChangeEvent } from './actor'
import type { Project, ProjectSettings } from './model'
import { PROJECT_FILE } from '../../shared/projectFile'
import { currentEditTrace, EditTrace, measureEditStage, runEditTrace } from '../../shared/editTrace'
import { AUTOSAVE_INTERVAL_DEFAULT_SECS, AUTOSAVE_INTERVAL_MAX_SECS, AUTOSAVE_INTERVAL_MIN_SECS } from '../../shared/save-status'
import { RETAIN_SNAPSHOTS, SNAPSHOT_EVERY_COMMITS, SNAPSHOT_EVERY_MS } from '../../shared/tuning'

/** Quiet window before a write — a 10-event drag coalesces into one. */
const DEBOUNCE_MS = 500
export const BACKUPS_DIR = 'Backups'
/** What a timer write fills before it takes the project file's place. Not the
 *  temp of `writeFileAtomic`: a forced save may run while this one is being
 *  written. `.tmp` keeps it out of packs and scans. */
export const AUTOSAVE_TEMP = `${PROJECT_FILE}.autosave.tmp`

export interface AutosaveFs {
  /** Replaces the file whole: on failure it throws and the previous file stays
   *  (atomicWrite.ts in production). */
  writeFile(path: string, text: string): void
  /** Creates or truncates the file, off this thread; resolves once its bytes
   *  are on the device. */
  writeSynced(path: string, text: string): Promise<void>
  /** Replaces `to` in one step; throws if it cannot. */
  rename(from: string, to: string): void
  exists(path: string): boolean
  copyFile(src: string, dest: string): void
  mkdirp(dir: string): void
  readdir(dir: string): string[]
  rm(path: string): void
}

export interface AutosaveDeps {
  actor: Pick<ActorHandle, 'subscribe' | 'snapshot'>
  fs: AutosaveFs
  /** workspace.current() — null in the blank-boot window before Save As / Open. */
  workspaceDir: () => string | null
  join: (...parts: string[]) => string
  /** serializeProjectToJson (persistence.ts) — injected to keep this module pure. */
  serialize: (p: Project) => string
  now?: () => Date
  debounceMs?: number
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (h: ReturnType<typeof setTimeout>) => void
  /** Called when the save state changes, never twice with the same state. */
  onSaveState?: (state: AutosaveSaveState) => void
}

/** `failing`: edits have been unsaved for at least the autosave interval and the
 *  latest write failed. `ok` follows a failing state only: `saved` when a write
 *  of this project succeeded, `reset` when `beginProject` withdrew it. */
export type AutosaveSaveState =
  | { kind: 'ok'; cause: 'saved' | 'reset' }
  | { kind: 'failing'; since: Date; lastSavedAt: Date | null; code: string | null; path: string; dir: string }

export interface AutosaveController {
  start(): void
  /** Writes now, skipping both timers (Cmd-S / project switch / quit gate).
   *  Synchronous, so a caller can shut its write gate in the same tick as the
   *  write and no edit falls between them. A timer write still on its way is
   *  dropped: this one is newer. A failed write throws and leaves the edits
   *  dirty for a later cycle. */
  forceFlush(): void
  /** Edits not on disk yet, those of a write still on its way included. */
  unsaved(): boolean
  /** The workspace now holds another project (or none): its unsaved age and
   *  last save start over, and a failing state reported for the previous one is
   *  withdrawn. */
  beginProject(): void
  /** A workspace replacement has begun, after its opening flush: nothing is
   *  written until `release`. The workspace slot may already name the next
   *  folder while the actor still holds the previous project, so any write
   *  here could land one project's state in the other's folder. */
  hold(): void
  /** The replacement settled. `keep`: the actor still holds the project the
   *  changes made during the hold belong to (a failed Open, a Save As), so
   *  they are owed to the disk; otherwise they belonged to the project that
   *  left and are dropped. */
  release(keep: boolean): void
  stop(): void
}

/** The longest edits may stay unsaved under continuous editing, in ms. */
export function autosaveMaxWaitMs(settings: Pick<ProjectSettings, 'autosave_interval_secs'>): number {
  const secs = settings.autosave_interval_secs
  if (typeof secs !== 'number' || !Number.isFinite(secs) || secs <= 0) return AUTOSAVE_INTERVAL_DEFAULT_SECS * 1000
  return Math.min(AUTOSAVE_INTERVAL_MAX_SECS, Math.max(AUTOSAVE_INTERVAL_MIN_SECS, secs)) * 1000
}

/** A timer write whose bytes are on their way to the device. */
interface PendingWrite {
  /** A forced save, a hold or a stop came after it: it must not take the
   *  project file's place. */
  dropped: boolean
  /** The first edit it does not hold. */
  editedSince: Date | null
  /** A timer that fired meanwhile, run once this write ends: both use
   *  `AUTOSAVE_TEMP`. */
  next: (() => void) | null
}

export function createAutosave(deps: AutosaveDeps): AutosaveController {
  const now = deps.now ?? (() => new Date())
  const debounceMs = deps.debounceMs ?? DEBOUNCE_MS
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h))

  let unsubscribe: (() => void) | null = null
  /** Restarted by every edit. */
  let quiet: ReturnType<typeof setTimeout> | null = null
  /** Armed by the first unsaved edit and never restarted by later ones, so a
   *  stream of edits cannot postpone the write past the autosave interval. */
  let deadline: ReturnType<typeof setTimeout> | null = null
  /** Edits not yet on disk. A failed write leaves it set. */
  let dirty = false
  /** When `dirty` was last set from clean: the age the failing state is judged by. */
  let dirtySince: Date | null = null
  let lastSavedAt: Date | null = null
  let reported: AutosaveSaveState = { kind: 'ok', cause: 'saved' }
  let commitsSinceSnapshot = 0
  let lastSnapshotAtMs = now().getTime()
  let pendingTraceId: string | undefined
  /** Between `hold` and `release`. */
  let held = false
  /** A change arrived during the hold. */
  let changedWhileHeld = false
  let writing: PendingWrite | null = null

  /** ISO-8601, no colons/dashes/dots — sorts lexicographically == chronologically
   *  (Windows-filename-safe). */
  function stamp(): string {
    return now().toISOString().replace(/[-:.]/g, '')
  }

  function persist(ws: string): void {
    const json = measureEditStage('serialize', () => deps.serialize(deps.actor.snapshot()))
    currentEditTrace()?.fact('jsonChars', json.length)
    measureEditStage('write_file', () => deps.fs.writeFile(deps.join(ws, PROJECT_FILE), json))
    saved(null)
  }

  /** `editedSince`: the first edit the write does not hold. */
  function saved(editedSince: Date | null): void {
    dirty = editedSince !== null
    dirtySince = editedSince
    lastSavedAt = now()
    if (reported.kind === 'failing') report({ kind: 'ok', cause: 'saved' })
  }

  function report(state: AutosaveSaveState): void {
    reported = state
    deps.onSaveState?.(state)
  }

  /** A write of project.wcpr failed. It is reported only once the edits have
   *  waited the autosave interval: a failure a later cycle fixes in time says
   *  nothing. The deadline always attempts a write at the interval, so judging
   *  at each failed attempt is enough. `atDeadline`: this attempt IS that
   *  deadline, which was armed no earlier than `dirtySince` — trusted over the
   *  wall clock, which may read a millisecond short of the timer. */
  function writeFailed(error: unknown, atDeadline: boolean): void {
    const ws = deps.workspaceDir()
    if (ws === null || !dirty || dirtySince === null) return
    const overdue = atDeadline
      || now().getTime() - dirtySince.getTime() >= autosaveMaxWaitMs(deps.actor.snapshot().settings)
    if (!overdue) return
    const code = (error as NodeJS.ErrnoException | null)?.code
    const next: AutosaveSaveState = {
      kind: 'failing', since: dirtySince, lastSavedAt, code: typeof code === 'string' ? code : null,
      path: deps.join(ws, PROJECT_FILE), dir: ws,
    }
    if (reported.kind === 'failing' && reported.code === next.code && reported.path === next.path
      && reported.since === next.since && reported.lastSavedAt === next.lastSavedAt) return
    report(next)
  }

  function takeSnapshot(ws: string): void {
    const src = deps.join(ws, PROJECT_FILE)
    if (!deps.fs.exists(src)) return // defensive: nothing to copy yet
    const backups = deps.join(ws, BACKUPS_DIR)
    try {
      deps.fs.mkdirp(backups)
      deps.fs.copyFile(src, deps.join(backups, `${stamp()}.json`))
      gcSnapshots(backups)
    } catch { /* best-effort; a setTimeout-callback throw would be an unhandled rejection */ }
  }

  function gcSnapshots(backups: string): void {
    const names = deps.fs.readdir(backups).filter((n) => n.endsWith('.json'))
    names.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)) // descending: newest (largest) first
    for (const stale of names.slice(RETAIN_SNAPSHOTS)) {
      try { deps.fs.rm(deps.join(backups, stale)) } catch { /* logged-only in prod; ignore */ }
    }
  }

  function clearTimers(): void {
    if (quiet !== null) { clearTimer(quiet); quiet = null }
    if (deadline !== null) { clearTimer(deadline); deadline = null }
  }

  /** The interval is read when the window opens, so an edit that changes the
   *  setting applies from the next unsaved edit on. */
  function armDeadline(): void {
    const ms = autosaveMaxWaitMs(deps.actor.snapshot().settings)
    const dueAt = performance.now() + ms
    deadline = setTimer(() => flushOnTimer(dueAt, true), ms)
  }

  function dropPendingWrite(): void {
    if (writing !== null) { writing.dropped = true; writing.next = null }
  }

  function flushOnTimer(dueAt: number, atDeadline: boolean): void {
    clearTimers()
    if (writing !== null) { writing.next = () => flushOnTimer(dueAt, atDeadline); return }
    const ws = deps.workspaceDir()
    const trace = pendingTraceId ? new EditTrace(pendingTraceId, 'main.autosave') : undefined
    pendingTraceId = undefined
    if (ws === null) return // no workspace yet — edits stay dirty for the next cycle
    trace?.fact('timerLateMs', Math.max(0, performance.now() - dueAt))
    const write: PendingWrite = { dropped: false, editedSince: null, next: null }
    writing = write
    void writeOnTimer(write, ws, atDeadline, trace).then(() => {
      writing = null
      if (dirty) write.next?.()
    })
  }

  /** Timer write: the project file, then a snapshot if the commit/time
   *  threshold passed. Waiting for the device takes most of it and is not done
   *  on this thread, so edits go on meanwhile. Never rejects. */
  async function writeOnTimer(write: PendingWrite, ws: string, atDeadline: boolean, trace: EditTrace | undefined): Promise<void> {
    const measure = <T>(stage: string, work: () => T): T => trace ? trace.measure(stage, work) : work()
    const temp = deps.join(ws, AUTOSAVE_TEMP)
    let ok = false
    try {
      const json = measure('serialize', () => deps.serialize(deps.actor.snapshot()))
      trace?.fact('jsonChars', json.length)
      const written = trace?.span('write_file')
      try {
        await deps.fs.writeSynced(temp, json)
        if (!write.dropped) deps.fs.rename(temp, deps.join(ws, PROJECT_FILE))
        written?.()
      } catch (error) { written?.(false); throw error }
      ok = true
      if (write.dropped) { removeTemp(temp); return }
      saved(write.editedSince)
      // One per timer write (a flurry coalesced into one write), NOT per raw
      // actor commit.
      commitsSinceSnapshot += 1
      if (commitsSinceSnapshot >= SNAPSHOT_EVERY_COMMITS || now().getTime() - lastSnapshotAtMs >= SNAPSHOT_EVERY_MS) {
        measure('backup_and_gc', () => takeSnapshot(ws))
        commitsSinceSnapshot = 0
        lastSnapshotAtMs = now().getTime()
      }
    } catch (error) {
      removeTemp(temp)
      if (write.dropped) return
      // The edits stay dirty; the next edit or the re-armed deadline retries.
      console.warn('[autosave] project.wcpr was not written; will retry', error)
      writeFailed(error, atDeadline)
      if (dirty && unsubscribe !== null && deadline === null) armDeadline()
    } finally { trace?.report(ok) }
  }

  function removeTemp(temp: string): void {
    try { deps.fs.rm(temp) } catch { /* the next timer write truncates it */ }
  }

  function onChange(e: ChangeEvent): void {
    // A workspace replacement (Open, New) swaps in a project read from or just
    // written to disk; it is not an edit. What autosave owes the disk, and what
    // the save status reports, is the user's edits only. A load-time repair
    // (upgrade, grid, relink) is written with the next edit.
    if (e.replaced) return
    if (held) { changedWhileHeld = true; return }
    markDirty()
  }

  function markDirty(): void {
    if (!dirty) dirtySince = now()
    dirty = true
    if (writing !== null) writing.editedSince ??= now()
    if (quiet !== null) clearTimer(quiet)
    // A coalesced save belongs to its latest edit; never attribute a later,
    // untraced edit to the previous drag. IDs are session-only, never persisted.
    pendingTraceId = currentEditTrace()?.id
    const dueAt = performance.now() + debounceMs
    quiet = setTimer(() => flushOnTimer(dueAt, false), debounceMs)
    if (deadline === null) armDeadline()
  }

  return {
    start() {
      if (unsubscribe) return
      unsubscribe = deps.actor.subscribe(onChange)
    },
    /** The force path always snapshots and resets the counters. */
    forceFlush(): void {
      // The replacement's opening flush already wrote every edit made before
      // it; a save asked for during the hold has nothing of its own to write.
      if (held) return
      clearTimers()
      dropPendingWrite()
      const traceId = pendingTraceId
      pendingTraceId = undefined
      try {
        runEditTrace(traceId, 'main.force_save', () => {
          const ws = deps.workspaceDir()
          if (ws === null) return
          persist(ws)
          measureEditStage('backup_and_gc', () => takeSnapshot(ws))
          commitsSinceSnapshot = 0
          lastSnapshotAtMs = now().getTime()
        })
      } catch (error) {
        writeFailed(error, false)
        if (dirty && unsubscribe !== null) armDeadline()
        throw error
      }
    },
    unsaved: () => dirty,
    beginProject() {
      dirtySince = dirty ? now() : null
      lastSavedAt = null
      // `writeFailed` trusts a deadline to have been armed no earlier than
      // `dirtySince`; one armed for the previous project would not be.
      if (deadline !== null) { clearTimer(deadline); deadline = null; armDeadline() }
      if (reported.kind === 'failing') report({ kind: 'ok', cause: 'reset' })
    },
    hold() {
      held = true
      changedWhileHeld = false
      clearTimers()
      dropPendingWrite()
    },
    release(keep) {
      if (!held) return
      held = false
      const owed = keep && changedWhileHeld
      changedWhileHeld = false
      if (owed) markDirty()
      else if (dirty && unsubscribe !== null && deadline === null) armDeadline()
    },
    stop() {
      held = false
      changedWhileHeld = false
      pendingTraceId = undefined
      clearTimers()
      dropPendingWrite()
      if (unsubscribe) { unsubscribe(); unsubscribe = null }
    },
  }
}
