import path from 'node:path'

/// Why the skill folder the Settings panel advertises is not the one this app
/// version ships.
///
/// - `not_built` — dev tree before `npm run build:skills`. The only benign
///   member, and the reason the others need their own names: a packaged build
///   reaching any of these is a defect, and the panel says so differently.
/// - `bundle_missing` — packaged, but no bundle rode along in `<resources>`.
/// - `incomplete` — a bundle exists without the `weftcut` skill inside it.
/// - `copy_failed` — the refresh into userData threw (permissions, full disk).
export type SkillsFault = 'not_built' | 'bundle_missing' | 'incomplete' | 'copy_failed'

/// What the user can be offered right now. It describes the app's own copy
/// under <userData>/skills only: the copies agent clients read live in their
/// own skills directories, out of the app's sight, so no state claims those are
/// installed or current.
///
/// `current` — the folder holds exactly what this app version ships.
/// `stale` is deliberately distinct from it: the folder is there and worth
/// handing out, but it was left by an earlier launch and its version is
/// whatever that launch shipped — which is exactly the drift the every-startup
/// refresh exists to prevent, so the panel warns rather than staying silent.
export type SkillsInstall =
  | { state: 'current'; dir: string }
  | { state: 'stale'; dir: string; fault: SkillsFault }
  | { state: 'unavailable'; dir: null; fault: SkillsFault }

/// The skill folder every layer above this one names literally: the panel
/// concatenates it onto `dir`, and `scripts/build-skills-lib.mjs` asserts the
/// build staged it under the same name.
const REQUIRED_SKILL = 'weftcut'

/// `installSkills` of `@weftcut/core`: makes `dest` mirror `source`, swapping a
/// staged tree in, and leaves an earlier copy whole when it cannot. `usable`:
/// `dest` holds `required`'s SKILL.md, whichever launch put it there.
export type MirrorSkills = (source: string, dest: string, required: string) => Promise<{ fault?: string | null; usable: boolean }>

/// Install the bundled agent skill folder into <userData>/skills/ at app
/// startup. That directory is what the Settings panel tells the user (or their
/// agent) to copy into the client's own skills directory: userData is the only
/// path stable across version upgrades on all three OSes — on AppImage the
/// install image mounts at a random point every run. The refresh runs on every
/// start, which is what keeps the copy from drifting from the app that ships
/// it; a start that cannot refresh reports `stale` rather than pretending.
///
/// The refresh mirrors: <userData>/skills/ is the app's, and after it holds
/// exactly the bundle, so a file a release removed does not linger for the
/// next copy to pick up.
///
/// Reports a fault instead of degrading silently. A packaged build has already
/// passed two gates that make every fault but `copy_failed` impossible
/// (`build:skills` over out/skills, afterPack over the packed copy), so one
/// reaching a user means something on that machine broke and the app has to be
/// able to say which part.
///
/// Shell-free on purpose (paths ride in as arguments) so Vitest can cover
/// it — `#shell` cannot load under the unit runner.
export async function installSkills(opts: {
  /// Packaged source: <resources>/skills (extraResources).
  resourcesSkills: string
  /// Dev source: <appRoot>/out/skills (present after build:skills).
  devSkills: string
  isPackaged: boolean
  userDataDir: string
}, mirror: MirrorSkills): Promise<SkillsInstall> {
  const source = opts.isPackaged ? opts.resourcesSkills : opts.devSkills
  const dir = path.join(opts.userDataDir, 'skills')
  const { fault: found, usable } = await mirror(source, dir, REQUIRED_SKILL)
    .catch(() => ({ fault: 'copy_failed', usable: false }))
  if (!found) return { state: 'current', dir }
  const fault = found === 'missing' ? (opts.isPackaged ? 'bundle_missing' : 'not_built') : found as SkillsFault
  return usable ? { state: 'stale', dir, fault } : { state: 'unavailable', dir: null, fault }
}
