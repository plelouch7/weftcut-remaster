// One in-memory POSIX disk behind every file seam the open and Save As paths
// use: the orchestrator's text files, the pool's stats and the project
// content copies. Times are whole milliseconds from a counter that
// moves on every write, never the wall clock.
import path from 'node:path'
import type { OrchestratorFs } from '../../workspace-orchestrator'
import type { ProjectContentFs } from '../../projectContent'
import type { FileStat } from '../../poolFiles'
import { errno } from './memAtomicIo'

interface Inode { data: string; atimeMs: number; mtimeMs: number }
type Entry = { kind: 'dir' } | { kind: 'symlink'; target: string } | { kind: 'file'; inode: Inode }

export interface MemDisk {
  entries: Map<string, Entry>
  /** Writes a file (creating its folders) with the given mtime in seconds. */
  put(p: string, data: string, mtimeSecs?: number): void
  read(p: string): string | undefined
  files(): string[]
  mtimeMs(p: string): number | undefined
  /** The errno copying a source fails with, null for the ones it copies. */
  refuse: { copy?: (src: string) => string | null }
  /** Every file copied, in order. */
  copied: string[]
  fs: OrchestratorFs & { copyFile(src: string, dst: string): void; readdir(dir: string): string[]; rename(a: string, b: string): void; writeSynced(path: string, text: string): Promise<void> }
  contentFs: ProjectContentFs
  poolFs: { stat(p: string): FileStat | null; statAll(paths: string[]): Promise<(FileStat | null)[]> }
}

export function memDisk(): MemDisk {
  const entries = new Map<string, Entry>([['/', { kind: 'dir' }]])
  let clock = 1_000_000
  const tick = () => (clock += 1000)
  const norm = (p: string) => path.posix.resolve(p)
  const file = (p: string) => { const e = entries.get(norm(p)); return e?.kind === 'file' ? e : undefined }
  const mkdirp = (d: string) => {
    for (let cur = norm(d); !entries.has(cur); cur = path.posix.dirname(cur)) entries.set(cur, { kind: 'dir' })
  }
  const requireParent = (p: string) => {
    if (entries.get(path.posix.dirname(norm(p)))?.kind !== 'dir') throw errno('ENOENT')
  }
  const children = (d: string) => {
    const dir = norm(d)
    return [...entries.keys()].filter(k => k !== dir && path.posix.dirname(k) === dir).map(k => path.posix.basename(k))
  }
  const newFile = (p: string, data: string, mtimeMs = tick()) => {
    entries.set(norm(p), { kind: 'file', inode: { data, atimeMs: mtimeMs, mtimeMs } })
  }
  const rename = (a: string, b: string) => {
    const from = norm(a), to = norm(b)
    if (!entries.has(from)) throw errno('ENOENT')
    requireParent(to)
    for (const [k, e] of [...entries]) {
      if (k !== from && !k.startsWith(`${from}/`)) continue
      entries.delete(k)
      entries.set(to + k.slice(from.length), e)
    }
  }
  const stat = (p: string): FileStat | null => {
    const e = file(p)
    return e ? { size: e.inode.data.length, mtimeSecs: Math.floor(e.inode.mtimeMs / 1000) } : null
  }
  const copied: string[] = []
  const refuse: MemDisk['refuse'] = {}

  /** The files at `p` and below, as native/src/project_files.rs finds them. */
  const under = (p: string, scratch: boolean, below = ''): { path: string; inode: Inode }[] => {
    const e = entries.get(norm(p))
    if (e?.kind === 'file') return [{ path: below, inode: e.inode }]
    if (e?.kind !== 'dir') return []
    return children(p).filter((name) => scratch || !(name.startsWith('.') || name.endsWith('.tmp'))).sort()
      .flatMap((name) => under(`${p}/${name}`, scratch, below ? `${below}/${name}` : name))
  }

  const contentFs: ProjectContentFs = {
    lstat: async (p) => {
      const e = entries.get(norm(p))
      if (!e) throw errno('ENOENT')
      return { isFile: () => e.kind === 'file' }
    },
    readdir: async (d) => {
      const e = entries.get(norm(d))
      if (!e) throw errno('ENOENT')
      if (e.kind !== 'dir') throw errno('ENOTDIR')
      return children(d)
    },
    mkdir: async (d) => { mkdirp(d) },
    listEntry: async (p, scratch) => under(p, scratch).map(({ path: below, inode }) => ({ path: below, size: inode.data.length })),
    copyEntry: async (from, to, { keep = false }) => {
      if (keep && entries.has(norm(to))) return 0
      const files = under(from, false)
      for (const { path: below, inode } of files) {
        const [src, dst] = [from, to].map((p) => norm(below ? `${p}/${below}` : p))
        const failure = refuse.copy?.(src)
        if (failure) throw errno(failure)
        copied.push(src)
        mkdirp(path.posix.dirname(dst))
        newFile(dst, inode.data, inode.mtimeMs)
      }
      return files.length
    },
    rename: async (a, b) => rename(a, b),
    realpath: async (p) => {
      if (!entries.has(norm(p))) throw errno('ENOENT')
      return norm(p)
    },
  }

  return {
    entries, refuse, copied, contentFs,
    put: (p, data, mtimeSecs) => { mkdirp(path.posix.dirname(p)); newFile(p, data, mtimeSecs === undefined ? undefined : mtimeSecs * 1000) },
    read: (p) => file(p)?.inode.data,
    files: () => [...entries].filter(([, e]) => e.kind === 'file').map(([k]) => k),
    mtimeMs: (p) => file(p)?.inode.mtimeMs,
    fs: {
      exists: (p) => entries.has(norm(p)),
      readFile: (p) => { const e = file(p); if (!e) throw errno('ENOENT'); return e.inode.data },
      writeFile: (p, t) => { mkdirp(path.posix.dirname(p)); newFile(p, t) },
      writeSynced: async (p, t) => { newFile(p, t) },
      mkdirp,
      rm: (p) => { const e = file(p); if (e) entries.delete(norm(p)) },
      copyFile: (s, d) => { const e = file(s); if (!e) throw errno('ENOENT'); newFile(d, e.inode.data) },
      readdir: (d) => children(d),
      rename,
    },
    poolFs: { stat, statAll: async (paths) => paths.map(stat) },
  }
}
