// apps/desktop/src/main/taste/view.ts
//
// The merged taste a project is in: its style's tokens with the project's
// TASTE.md overrides on top, each leaf carrying where it came from. This is
// what `project://taste` serves and what layer creation and the lint read
// (spec H1-D2). The app never writes TASTE.md; it only reads and reports.
//
// Merge depth is fixed by the schema, not by the data: palette entries, each
// role's text fields, caption fields and floors merge one key at a time;
// `outline`, `shadow`, `position` and `anchor` are whole values, so a TASTE
// that sets an outline width alone does not inherit a colour it never chose.

import { createHash } from 'node:crypto'
import path from 'node:path'
import { BUILTIN_GRAPHIC_ROLES } from '../../shared/graphicRole'
import { listStyleDirs, packageHash, readStyleFile, readTasteFile, STYLES_DIR, TASTE_FILE, type Frontmatter, type HashFiles, type TasteFile } from './packages'
import { validateMotifs, validateRoles, validateTokens, type MotifsByRole, type RoleDeclaration, type TasteDiagnostic, type TasteSource, type Tokens } from './schema'
import type { Manifest } from '../../shared/motifs/catalog'

export const DEFAULT_STYLE = 'weftcut-default'

export interface TasteRole { name: string; builtin: boolean; declared_by: 'builtin' | TasteSource; description?: string }

/** What the view says about one Motif a role is drawn with. */
export interface TasteMotif {
  id: string
  name: string
  size: [number, number]
  graphic_role: string | null
  props_schema: Manifest['props_schema']
}

/** A role's Motifs, in preference order, and which file named them. */
export interface TasteRoleMotifs { ids: string[]; source: TasteSource; motifs?: TasteMotif[] }

/** Looks a Motif up in the app's catalog; null when there is none by that id. */
export type MotifLookup = (id: string) => Manifest | null

/** Where a style package was found. */
export type StyleOrigin = 'builtin' | 'project' | 'user'

export interface TasteView {
  style: { name: string; hash: string; origin: StyleOrigin; pinned: string | null; pin_matches: boolean | null }
  taste: { path: string | null; present: boolean }
  roles: TasteRole[]
  tokens: Tokens
  /** Graphic role → the style's example Motifs for it (or TASTE.md's):
   *  a starting point an agent uses, forks or departs from, not a template. */
  motifs: Record<string, TasteRoleMotifs>
  /** Font slot → which of its families the font catalog holds, in the
   *  project's `Fonts/` or on this machine (with the host's family list;
   *  absent without one). */
  fonts?: Record<string, { wanted: string[]; resolved: string | null; missing: string[] }>
  /** Dotted token path → the layer that set it. */
  provenance: Record<string, TasteSource>
  prose: { style: string; taste: string | null }
  diagnostics: TasteDiagnostic[]
  /** Changes when the style package or TASTE.md changes. */
  revision: string
}

/** Where style packages are looked up. `project` is the open project's
 *  `Styles/`; `locate` sets it from the project folder it is given. */
export interface StyleDirs { builtin: string; user: string | null; project?: string | null }

const STYLE_KEYS = ['name', 'version', 'description', 'roles', 'tokens', 'motifs']
const TASTE_KEYS = ['extends', 'roles', 'tokens', 'motifs']

type Located = { name: string; dir: string; origin: StyleOrigin }

/** Lookup order: built-in, then the project's `Styles/`, then the user's
 *  packages. A project or user package named like a built-in is never read:
 *  `weftcut-default` always means the shipped one. The project's copy comes
 *  before the user's so the folder renders the same style on any machine
 *  (ADR 0176). */
function styleRoots(dirs: StyleDirs): Array<[StyleOrigin, string | null]> {
  return [['builtin', dirs.builtin], ['project', dirs.project ?? null], ['user', dirs.user]]
}

function findStyle(dirs: StyleDirs, name: string): Located | null {
  for (const [origin, root] of styleRoots(dirs)) {
    const dir = listStyleDirs(root).get(name)
    if (dir) return { name, dir, origin }
  }
  return null
}

export function listStyles(dirs: StyleDirs): Array<{ name: string; origin: StyleOrigin }> {
  const seen = new Set<string>()
  const out: Array<{ name: string; origin: StyleOrigin }> = []
  for (const [origin, root] of styleRoots(dirs)) {
    for (const name of listStyleDirs(root).keys()) if (!seen.has(name)) { seen.add(name); out.push({ name, origin }) }
  }
  return out
}

function unknownKeys(data: Record<string, unknown>, known: string[], source: TasteSource, diagnostics: TasteDiagnostic[]) {
  for (const k of Object.keys(data)) if (!known.includes(k)) diagnostics.push({ severity: 'warning', source, path: k, message: 'unknown frontmatter key; ignored' })
}

/** Read one package's roles and tokens. A diagnostic here is the style
 *  author's; the view still serves whatever validated. */
function styleLayer(name: string, fm: Frontmatter, diagnostics: TasteDiagnostic[]) {
  if (fm.error || !fm.data) {
    diagnostics.push({ severity: 'error', source: 'style', message: `${name}/STYLE.md: ${fm.error ?? 'no frontmatter'}` })
    return { roles: [] as RoleDeclaration[], tokens: {} as Tokens, motifs: {} as MotifsByRole }
  }
  unknownKeys(fm.data, STYLE_KEYS, 'style', diagnostics)
  if (fm.data.name !== undefined && fm.data.name !== name)
    diagnostics.push({ severity: 'warning', source: 'style', path: 'name', message: `name ${String(fm.data.name)} differs from the package folder ${name}; the folder name is the style's name` })
  const roles = validateRoles(fm.data.roles, 'style', diagnostics)
  const known = new Set<string>([...BUILTIN_GRAPHIC_ROLES, ...roles.map((r) => r.name)])
  return { roles, tokens: validateTokens(fm.data.tokens, 'style', known, diagnostics), motifs: validateMotifs(fm.data.motifs, 'style', known, diagnostics) }
}

/** `name` or `name@<hex>`; the hex is a prefix of the package hash. */
export function parseExtends(raw: unknown, diagnostics: TasteDiagnostic[]): { name: string; pin: string | null } {
  if (raw === undefined) return { name: DEFAULT_STYLE, pin: null }
  const m = typeof raw === 'string' ? /^([a-z0-9][a-z0-9_-]{0,63})(?:@([0-9a-f]{8,64}))?$/.exec(raw) : null
  if (!m) {
    diagnostics.push({ severity: 'error', source: 'taste', path: 'extends', message: `expected <style> or <style>@<hash>; using ${DEFAULT_STYLE}` })
    return { name: DEFAULT_STYLE, pin: null }
  }
  return { name: m[1]!, pin: m[2] ?? null }
}

type Leaf = { value: unknown; source: TasteSource }

/** Flatten tokens to dotted leaves at the schema's merge depth. */
function leaves(tokens: Tokens, source: TasteSource, into: Map<string, Leaf>) {
  for (const [name, c] of Object.entries(tokens.palette ?? {})) into.set(`palette.${name}`, { value: c, source })
  for (const [role, block] of Object.entries(tokens.text ?? {}))
    for (const [k, v] of Object.entries(block)) into.set(`text.${role}.${k}`, { value: v, source })
  for (const [k, v] of Object.entries(tokens.caption ?? {})) into.set(`caption.${k}`, { value: v, source })
  for (const [rule, n] of Object.entries(tokens.floors ?? {})) into.set(`floors.${rule}`, { value: n, source })
  for (const [key, v] of Object.entries(tokens.motif ?? {})) into.set(`motif.${key}`, { value: v, source })
  // A slot's list is replaced whole: a TASTE that names one face means that face.
  for (const [slot, list] of Object.entries(tokens.fonts ?? {})) into.set(`fonts.${slot}`, { value: list, source })
}

function unflatten(flat: Map<string, Leaf>): Tokens {
  const out: Record<string, Record<string, unknown>> = {}
  for (const [key, { value }] of flat) {
    const parts = key.split('.')
    const group = (out[parts[0]!] ??= {})
    if (parts[0] === 'text') ((group[parts[1]!] ??= {}) as Record<string, unknown>)[parts[2]!] = value
    else group[parts[1]!] = value
  }
  return out as Tokens
}

const COLOR_FIELDS = new Set(['color'])

/** Palette names must resolve against the merged palette; an unresolved one
 *  is dropped so consumers never see a colour they cannot paint. */
function checkColorNames(flat: Map<string, Leaf>, diagnostics: TasteDiagnostic[]) {
  const named = (v: unknown) => typeof v === 'string' && !v.startsWith('#')
  for (const [key, leaf] of [...flat]) {
    const field = key.split('.').pop()!
    const refs: string[] = []
    if (COLOR_FIELDS.has(field) && named(leaf.value)) refs.push(leaf.value as string)
    if ((field === 'outline' || field === 'shadow') && leaf.value && named((leaf.value as { color: unknown }).color))
      refs.push((leaf.value as { color: string }).color)
    for (const ref of refs) if (!flat.has(`palette.${ref}`)) {
      diagnostics.push({ severity: 'error', source: leaf.source, path: `tokens.${key}`, message: `palette has no colour named ${ref}` })
      flat.delete(key)
    }
  }
}

/** Each role's Motifs: a TASTE.md list replaces its style's for that role.
 *  With a catalog to look in, an id it does not hold is dropped with a
 *  diagnostic, and the rest carry what the agent needs to place them. */
function mergeMotifs(style: MotifsByRole, taste: MotifsByRole, lookup: MotifLookup | undefined, diagnostics: TasteDiagnostic[]): Record<string, TasteRoleMotifs> {
  const out: Record<string, TasteRoleMotifs> = {}
  for (const [role, ids] of Object.entries({ ...style, ...taste })) {
    const source: TasteSource = role in taste ? 'taste' : 'style'
    if (!lookup) { out[role] = { ids, source }; continue }
    const motifs: TasteMotif[] = []
    for (const id of ids) {
      const m = lookup(id)
      if (!m) { diagnostics.push({ severity: 'error', source, path: `motifs.${role}`, message: `no Motif ${id} in the app's catalog; dropped` }); continue }
      motifs.push({ id, name: m.name, size: m.size, graphic_role: m.graphic_role ?? null, props_schema: m.props_schema })
    }
    if (motifs.length) out[role] = { ids: motifs.map((m) => m.id), source, motifs }
  }
  return out
}

interface Source { file: TasteFile | { path: string; error: string } | null; taste: Frontmatter | null; pin: string | null; asked: string; style: Located }

/** The project's TASTE.md and the style it extends. */
function locate(styleDirs: StyleDirs, projectDir: string | null, diagnostics: TasteDiagnostic[]): Source {
  const dirs: StyleDirs = { ...styleDirs, project: projectDir === null ? null : path.join(projectDir, STYLES_DIR) }
  const file = readTasteFile(projectDir)
  const taste = file && 'frontmatter' in file ? file.frontmatter : null
  if (file && 'error' in file) diagnostics.push({ severity: 'error', source: 'taste', message: `TASTE.md: ${file.error}` })
  if (taste?.error) diagnostics.push({ severity: 'error', source: 'taste', message: `TASTE.md: ${taste.error}; using its style alone` })
  if (taste?.data) unknownKeys(taste.data, TASTE_KEYS, 'taste', diagnostics)

  const ext = parseExtends(taste?.data?.extends, diagnostics)
  let style = findStyle(dirs, ext.name)
  if (!style) {
    diagnostics.push({ severity: 'error', source: 'taste', path: 'extends', message: `no style named ${ext.name}; using ${DEFAULT_STYLE}` })
    style = findStyle(dirs, DEFAULT_STYLE)
  }
  if (!style) throw new Error(`the built-in style ${DEFAULT_STYLE} is missing from ${dirs.builtin}`)
  return { file, taste, pin: ext.pin, asked: ext.name, style }
}

/** What each layer declares, validated. */
function readLayers(at: Source, styleFile: Frontmatter, diagnostics: TasteDiagnostic[]) {
  const data = at.taste?.data ?? null
  const style = styleLayer(at.style.name, styleFile, diagnostics)
  const tasteRoles = data ? validateRoles(data.roles, 'taste', diagnostics) : []
  const roles: TasteRole[] = [
    ...BUILTIN_GRAPHIC_ROLES.map((name) => ({ name, builtin: true, declared_by: 'builtin' as const })),
    ...style.roles.map((r) => ({ ...r, builtin: false, declared_by: 'style' as const })),
    ...tasteRoles.filter((r) => !style.roles.some((s) => s.name === r.name)).map((r) => ({ ...r, builtin: false, declared_by: 'taste' as const })),
  ]
  const roleNames = new Set(roles.map((r) => r.name))
  return { style, roles, roleNames, tasteTokens: data ? validateTokens(data.tokens, 'taste', roleNames, diagnostics) : {} }
}

function mergeTokens(style: Tokens, taste: Tokens, diagnostics: TasteDiagnostic[]): Map<string, Leaf> {
  const flat = new Map<string, Leaf>()
  leaves(style, 'style', flat)
  leaves(taste, 'taste', flat)
  checkColorNames(flat, diagnostics)
  return flat
}

/** `tasteView`'s tokens alone, for layer creation. Synchronous because it runs
 *  inside the actor's commands, so it never hashes the package. */
export function tasteTokens(styleDirs: StyleDirs, projectDir: string | null): Tokens {
  const unreported: TasteDiagnostic[] = []
  const at = locate(styleDirs, projectDir, unreported)
  const { style, tasteTokens: taste } = readLayers(at, readStyleFile(at.style.dir), unreported)
  return unflatten(mergeTokens(style.tokens, taste, unreported))
}

/** The merged view for a project folder (null: no project open, so the
 *  default style alone). Fails only when the default style itself is
 *  missing — a broken install, not an authoring mistake — or its package
 *  cannot be read. `motif` looks ids up in the Motif catalog; without it, role
 *  Motifs are listed unchecked. */
export async function tasteView(styleDirs: StyleDirs, projectDir: string | null, opts: { hashFiles: HashFiles; motif?: MotifLookup; fonts?: ReadonlySet<string> | null }): Promise<TasteView> {
  const diagnostics: TasteDiagnostic[] = []
  const at = locate(styleDirs, projectDir, diagnostics)
  const { file, taste, pin } = at
  const { name, dir, origin } = at.style
  // Hashed before STYLE.md is read: an edit landing in between leaves newer
  // tokens under the older revision, which the next read replaces. The other
  // order would keep an audit of the older tokens fresh.
  const hash = await packageHash(dir, opts.hashFiles)
  const styleFile = readStyleFile(dir)
  const pinMatches = pin === null || name !== at.asked ? null : hash.startsWith(pin)
  if (pinMatches === false)
    diagnostics.push({ severity: 'warning', source: 'taste', path: 'extends', message: `pinned ${name}@${pin}, but the installed package is @${hash.slice(0, 12)}; its tokens may have changed since this project pinned it` })

  const { style, roles, roleNames, tasteTokens } = readLayers(at, styleFile, diagnostics)
  const motifs = mergeMotifs(style.motifs, taste?.data ? validateMotifs(taste.data.motifs, 'taste', roleNames, diagnostics) : {}, opts.motif, diagnostics)
  const flat = mergeTokens(style.tokens, tasteTokens, diagnostics)

  const tokens = unflatten(flat)
  const installed = opts.fonts
  const fonts = installed && tokens.fonts ? Object.fromEntries(Object.entries(tokens.fonts).map(([slot, wanted]) => {
    const has = (f: string) => installed.has(f.toLowerCase())
    return [slot, { wanted, resolved: wanted.find(has) ?? null, missing: wanted.filter((f) => !has(f)) }]
  })) : undefined
  const revision = createHash('sha256').update(hash).update('\0').update(file && 'text' in file ? file.text : '').digest('hex')
  return {
    style: { name, hash, origin, pinned: pin, pin_matches: pinMatches },
    taste: { path: file?.path ?? (projectDir === null ? null : path.join(projectDir, TASTE_FILE)), present: file !== null },
    roles,
    tokens,
    motifs,
    ...(fonts ? { fonts } : {}),
    provenance: Object.fromEntries([...[...flat].map(([k, l]) => [k, l.source] as const), ...Object.entries(motifs).map(([role, m]) => [`motifs.${role}`, m.source] as const)]),
    prose: { style: styleFile.prose, taste: taste?.prose || null },
    diagnostics,
    revision,
  }
}
