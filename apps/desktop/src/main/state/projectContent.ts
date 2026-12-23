// apps/desktop/src/main/state/projectContent.ts
//
// The files a project folder holds beside project.wcpr, and how they travel
// inside or between folders: Save As copies them to the new folder, a pack
// lists the same files (ADR 0178), and the open carries out the file moves and
// copies a schema upgrade planned.
//
// A copy is a clone where the volume can make one, else a hard link, else a
// byte copy. A hard link shares its bytes with the source folder: an edit
// made in place to one file changes the other too, and the folder that did
// not make the edit then reports its file as changed (ADR 0153). Media files
// are never edited in place by the app, so only files under `Media/` are
// linked; `TASTE.md`, style packages, fonts and the other files people may
// replace or edit are always copied. The disk work is native
// (native/src/project_files.rs).
import path from 'node:path'
import { MEDIA, isPortableSegment, parseProjectPath, projectPathOf, type ProjectPath } from '../../shared/projectPath'
import { STYLES_DIR, TASTE_FILE } from '../taste/packages'
import { LUTS_DIR } from '../../shared/effects/cube'
import { MATTES_DIR } from '../../shared/effects/matte'
import { FONTS_DIR } from '../fonts/projectFonts'
import { PROJECT_MOTIFS_DIR } from '../motif/projectStore'
import { PROJECT_FILE } from '../../shared/projectFile'
import type { FilePlan } from './migrate'
import { toNative, type PathPlatform } from './projectPathNative'

/** The project's ignore file. People edit it, so it is content that is
 *  copied, never linked. */
export const GITIGNORE = parseProjectPath('.gitignore')

/** What Save As copies, beside `Motifs/` (motif/projectCopy.ts): each a
 *  folder copied whole or a file, when present. Everything else in the folder
 *  (`PROJECT_MACHINE_LOCAL` and anything the app did not put there) stays
 *  behind. */
export const PROJECT_CONTENT: readonly ProjectPath[] = [
  MEDIA, parseProjectPath(FONTS_DIR), parseProjectPath(LUTS_DIR), parseProjectPath(MATTES_DIR), parseProjectPath(STYLES_DIR), parseProjectPath(TASTE_FILE),
  parseProjectPath('export.json'), parseProjectPath('view.json'), GITIGNORE,
]

/** The top-level names a pack may hold: project.wcpr, the project content
 *  and `Motifs/`. An unpack refuses an archive entry under any other name. */
export const PACK_TOP_LEVEL: readonly string[] = [PROJECT_FILE, ...PROJECT_CONTENT, PROJECT_MOTIFS_DIR]

/** What the app keeps in a project folder for this machine alone, as
 *  `.gitignore` patterns: caches it rebuilds, autosave and Motif history
 *  backups, logs, exports, and the pre-upgrade `project.pre-v*.json` files. */
export const PROJECT_MACHINE_LOCAL: readonly string[] = [
  '/Cache/', '/Backups/', '/Logs/', '/output/', '/project.pre-v*.json', '*.tmp',
]

/** The `.gitignore` a project gets when it has none. */
export const DEFAULT_GITIGNORE =
  `# This machine's files: WeftCut rebuilds or keeps them for this machine alone.\n${PROJECT_MACHINE_LOCAL.join('\n')}\n`

/** Writes `DEFAULT_GITIGNORE` into the project folder `dir` when it holds no
 *  `.gitignore`; one already there is the user's and stays. */
export function ensureGitignore(dir: string, fs: { exists(path: string): boolean; writeFile(path: string, text: string): void }, join: (...parts: string[]) => string): void {
  const file = join(dir, GITIGNORE)
  if (!fs.exists(file)) fs.writeFile(file, DEFAULT_GITIGNORE)
}

/** The disk a copy works on: node:fs/promises and the native file calls.
 *  `lstat` and `realpath` reject with ENOENT for a missing path. */
export interface ProjectContentFs {
  lstat(p: string): Promise<{ isFile(): boolean }>
  readdir(dir: string): Promise<string[]>
  mkdir(dir: string, opts: { recursive: true }): Promise<unknown>
  rename(from: string, to: string): Promise<void>
  realpath(p: string): Promise<string>
  /** The files `copyEntry` copies from `p`, in name order: `path` is
   *  `/`-separated below `p`, empty for `p` itself. `scratch` adds the hidden
   *  and `*.tmp` names inside a folder, which a copy leaves behind. */
  listEntry(p: string, scratch: boolean): Promise<{ path: string; size: number }[]>
  /** Copies a folder whole or one file, making the folders above it, and
   *  answers how many files it placed: 0 for a symbolic link or a missing
   *  path. Rejects on the first file that fails. `link` allows hard links
   *  (media only); `keep` leaves a `to` that is already there as it is. */
  copyEntry(from: string, to: string, opts: { link?: boolean; keep?: boolean }): Promise<number>
}

/** The path rules of `platform`: the host's in production, another OS's in
 *  tests that stand in for it. One library for every path a copy builds, so a
 *  folder named the Windows way is never split the POSIX way. */
type PathLib = typeof path.posix
const pathLib = (platform: PathPlatform): PathLib => (platform === 'win32' ? path.win32 : path.posix)

function errorCode(error: unknown): string | undefined {
  return (error as { code?: unknown } | null)?.code as string | undefined
}

/** `dir` as the file system resolves it, links and case included; `dir`
 *  itself while it does not exist. */
async function realDir(fs: ProjectContentFs, dir: string, l: PathLib): Promise<string> {
  try { return await fs.realpath(dir) } catch { return l.resolve(dir) }
}

/** Whether `a` and `b` name one folder, however spelled. */
export async function sameFolder(fs: ProjectContentFs, a: string, b: string, platform: PathPlatform = process.platform): Promise<boolean> {
  const l = pathLib(platform)
  return (await realDir(fs, a, l)) === (await realDir(fs, b, l))
}

function isInside(child: string, parent: string, l: PathLib): boolean {
  const rel = l.relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${l.sep}`) && !l.isAbsolute(rel))
}

async function lstatOrNull(fs: Pick<ProjectContentFs, 'lstat'>, p: string) {
  try { return await fs.lstat(p) } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw error
  }
}

/** Save As: copies the project content (`PROJECT_CONTENT`) of the folder
 *  `from` into the existing folder `to`, replacing files of the same name.
 *  Nothing is copied when both name one folder. Throws on the first file that
 *  fails, and refuses a `to` inside a folder Save As copies (`Media/`,
 *  `Fonts/`, `LUTs/`, `Mattes/`, `Styles/`, `Motifs/`), which the copy would copy into itself. */
export async function copyProjectContent(from: string, to: string, fs: ProjectContentFs, platform: PathPlatform = process.platform): Promise<void> {
  const l = pathLib(platform)
  const target = await realDir(fs, to, l)
  if (target === await realDir(fs, from, l)) return
  for (const folder of [...PROJECT_CONTENT, parseProjectPath(PROJECT_MOTIFS_DIR)]) {
    if (isInside(target, await realDir(fs, toNative(from, folder, platform), l), l))
      throw new Error(`A project cannot be saved inside the ${folder} folder of the project it is saved from`)
  }
  for (const entry of PROJECT_CONTENT) await fs.copyEntry(toNative(from, entry, platform), toNative(to, entry, platform), { link: entry === MEDIA })
}

/** One file of a pack and its size in bytes. */
export interface PackEntry { path: ProjectPath; size: number }

/** What a pack of the project folder `dir` holds: project.wcpr first, then
 *  every file Save As copies into a new folder — the project content
 *  (`PROJECT_CONTENT`) and `Motifs/<id>/` for each id of the project's Motif
 *  table (motif/projectCopy.ts). Never `Backups/` or another machine-local
 *  entry. project.wcpr leads because autosave may rewrite it while the pack
 *  runs, and the pack fails on a file whose size changed before it was read.
 *
 *  `pooled` is the media pool's project paths: a file under `Media/` the pool
 *  draws is listed even when its name is one the folder walk skips as scratch
 *  (an imported `.voice.wav`), as Save As's `copyLateFiles` copies it. */
export async function packFiles(dir: string, motifIds: Iterable<string>, fs: Pick<ProjectContentFs, 'listEntry'>, platform: PathPlatform = process.platform, pooled: Iterable<ProjectPath> = []): Promise<PackEntry[]> {
  const out: PackEntry[] = []
  /** `scratch` as `listEntry` takes it: a Motif folder is copied whole, so it
   *  is listed whole. A name no project path can take is left out: no project
   *  record can name it, and an archive entry must be a project path. */
  const add = async (entry: ProjectPath, scratch = false): Promise<void> => {
    for (const { path: below, size } of await fs.listEntry(toNative(dir, entry, platform), scratch)) {
      const names = below === '' ? [] : below.split('/')
      if (names.every(isPortableSegment)) out.push({ path: projectPathOf(...entry.split('/'), ...names), size })
    }
  }
  await add(parseProjectPath(PROJECT_FILE))
  for (const entry of PROJECT_CONTENT) await add(entry)
  const listed = new Set<string>(out.map(e => e.path))
  for (const p of pooled) {
    if (listed.has(p) || !p.startsWith(`${MEDIA}/`)) continue
    listed.add(p)
    await add(p)
  }
  for (const id of [...motifIds].sort()) {
    if (!isPortableSegment(id) || id.startsWith('.')) continue
    await add(projectPathOf(PROJECT_MOTIFS_DIR, id), true)
  }
  return out
}

/** After Save As switched folders: copies each of `paths` that is in `from`
 *  but not in `to`. An import that finished while the content was being
 *  copied put its file in `from` after the copy passed it. Never throws: the
 *  folders have already switched, and a file that fails shows as missing. */
export async function copyLateFiles(from: string, to: string, paths: readonly ProjectPath[], fs: Pick<ProjectContentFs, 'copyEntry'>, platform: PathPlatform = process.platform): Promise<void> {
  for (const p of paths) {
    try {
      await fs.copyEntry(toNative(from, p, platform), toNative(to, p, platform), { link: true, keep: true })
    } catch (error) {
      console.warn('[project] a media file was not copied to the saved folder', p, error)
    }
  }
}

/** A planned copy that left its target without a file. */
export interface MissingFile { path: string; diagnostic: string }

/** Carries out a schema upgrade's file plans in the folder `dir`, each at
 *  most once: a plan whose target is already there is done. A move whose
 *  source is gone is skipped. Never throws: answers the copies that left
 *  their target without a file. */
export async function placeFilePlans(dir: string, plans: readonly FilePlan[], fs: ProjectContentFs, platform: PathPlatform = process.platform): Promise<MissingFile[]> {
  const l = pathLib(platform)
  const missing: MissingFile[] = []
  for (const plan of plans) {
    try {
      let from = toNative(dir, parseProjectPath(plan.from), platform)
      const to = toNative(dir, parseProjectPath(plan.to), platform)
      if (await lstatOrNull(fs, to)) continue
      let source = await lstatOrNull(fs, from)
      if (!source?.isFile() && plan.mode === 'copy' && plan.recorded && l.isAbsolute(plan.recorded)) {
        from = plan.recorded
        source = await lstatOrNull(fs, from).catch(() => null)
      }
      if (!source?.isFile()) {
        if (plan.mode === 'copy') missing.push({ path: plan.to, diagnostic: `${plan.from} is not in the project folder` })
        continue
      }
      // Never a link: later syntheses reuse the cached voiceover, and an edit
      // made in place to the project's file would change what they reuse.
      if (plan.mode === 'copy') {
        if (!(await fs.copyEntry(from, to, {}))) throw new Error(`${from} is gone`)
      } else {
        await fs.mkdir(l.dirname(to), { recursive: true })
        await fs.rename(from, to)
      }
    } catch (error) {
      if (plan.mode === 'copy') missing.push({ path: plan.to, diagnostic: String(error) })
      else console.warn('[project] planned file move failed', plan, error)
    }
  }
  return missing
}
