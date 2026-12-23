// apps/desktop/src/main/taste/packages.ts
//
// Reading style packages and TASTE.md files off disk. A style is a directory
// whose STYLE.md carries YAML frontmatter (name, version, description, roles,
// tokens) and prose; any other files in it (Motifs, a caption preset, an
// exemplar) belong to the package and count toward its identity. The identity
// is a SHA-256 over every file's relative path and bytes, like a Motif
// package's revision, so a project can pin the exact package it was made with.

import { existsSync, promises, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'

export const STYLE_FILE = 'STYLE.md'
export const TASTE_FILE = 'TASTE.md'
/** The project folder's style packages, one directory per style. */
export const STYLES_DIR = 'Styles'
/** Style and TASTE files are small; anything bigger is not one. */
const MAX_TEXT_BYTES = 256 * 1024
const MAX_PACKAGE_FILES = 1000

export interface Frontmatter {
  data: Record<string, unknown> | null
  prose: string
  /** Why `data` is null when the file has frontmatter that did not parse. */
  error?: string
}

/** Parsed frontmatter by file text: every layer creation reads the same two
 *  files, and parsing their YAML costs more than reading them. */
const parsed = new Map<string, Frontmatter>()
const MAX_PARSED = 8

/** Split `---\n<yaml>\n---\n<prose>`. A file without a leading fence is all
 *  prose with no data. The result is shared between calls: never change it. */
export function readFrontmatter(text: string): Frontmatter {
  let fm = parsed.get(text)
  if (!fm) {
    fm = parseFrontmatter(text)
    if (parsed.size >= MAX_PARSED) parsed.delete(parsed.keys().next().value!)
    parsed.set(text, fm)
  }
  return fm
}

function parseFrontmatter(text: string): Frontmatter {
  const src = text.replace(/^﻿/, '')
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(src)
  if (!m) return { data: null, prose: src.trim() }
  const prose = src.slice(m[0].length).trim()
  try {
    const data = parseYaml(m[1]!, { maxAliasCount: 0 }) as unknown
    if (data === null || data === undefined) return { data: {}, prose }
    if (typeof data !== 'object' || Array.isArray(data)) return { data: null, prose, error: 'frontmatter is not a mapping' }
    return { data: data as Record<string, unknown>, prose }
  } catch (e) {
    return { data: null, prose, error: `frontmatter is not valid YAML: ${(e as Error).message.split('\n')[0]}` }
  }
}

/** Lowercase hex SHA-256 over `files` in the order given, each one's JSON
 *  `[path, byte length]` then its bytes (native `hashPackageFiles`). Paths are
 *  relative to `root`, with `/`. */
export type HashFiles = (root: string, files: string[]) => Promise<string>

/** The package's files in hash order. The order is `localeCompare`'s, so it
 *  is settled here and not in Rust, which has no ICU collation. */
async function walk(root: string, rel = '', out: string[] = []): Promise<string[]> {
  for (const e of (await promises.readdir(path.join(root, rel), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith('.')) continue
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) await walk(root, r, out)
    else if (e.isFile()) out.push(r)
    if (out.length > MAX_PACKAGE_FILES) throw new Error(`style package has more than ${MAX_PACKAGE_FILES} files`)
  }
  return out
}

export async function packageHash(dir: string, hashFiles: HashFiles): Promise<string> {
  return hashFiles(dir, await walk(dir))
}

function readText(file: string): string {
  if (statSync(file).size > MAX_TEXT_BYTES) throw new Error(`${path.basename(file)} is larger than ${MAX_TEXT_BYTES / 1024} KiB`)
  return readFileSync(file, 'utf8')
}

/** A package's STYLE.md. */
export function readStyleFile(dir: string): Frontmatter {
  return readFrontmatter(readText(path.join(dir, STYLE_FILE)))
}

/** Package directories under `root` by folder name; a missing root is empty. */
export function listStyleDirs(root: string | null): Map<string, string> {
  const out = new Map<string, string>()
  if (!root || !existsSync(root)) return out
  for (const e of readdirSync(root, { withFileTypes: true }))
    if (e.isDirectory() && !e.name.startsWith('.') && existsSync(path.join(root, e.name, STYLE_FILE))) out.set(e.name, path.join(root, e.name))
  return out
}

export interface TasteFile { path: string; text: string; frontmatter: Frontmatter }

/** The project's TASTE.md, or null when the project has none. */
export function readTasteFile(projectDir: string | null): TasteFile | { path: string; error: string } | null {
  if (!projectDir) return null
  const file = path.join(projectDir, TASTE_FILE)
  if (!existsSync(file)) return null
  try {
    const text = readText(file)
    return { path: file, text, frontmatter: readFrontmatter(text) }
  } catch (e) {
    return { path: file, error: (e as Error).message }
  }
}
