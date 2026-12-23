import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
export function validateVersion(version) {
  if (typeof version !== 'string' || !STABLE.test(version)) {
    throw new Error(`Expected a stable SemVer without leading zeroes, got ${version}`)
  }
  return version
}
export function compareVersions(a, b) {
  const left = validateVersion(a).split('.').map(BigInt)
  const right = validateVersion(b).split('.').map(BigInt)
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1
  }
  return 0
}
export function planRelease(version, releases) {
  validateVersion(version)
  const published = releases.filter(r => !r.isDraft && STABLE.test(r.tagName?.slice(1)) && r.tagName.startsWith('v'))
  if (published.some(r => compareVersions(version, r.tagName.slice(1)) < 0)) {
    throw new Error('Release version must not go backwards')
  }
  return version !== '0.0.0' && !published.some(r => r.tagName === `v${version}`)
}
// Only the push that changes the version is a release candidate. Retrying an
// unpublished version on every later push would ship code the bump never
// meant to release, and turn one failed release into a red (stale draft) or
// re-notarizing run per push. `previous` is null when the push has no parent
// to compare with, such as a branch creation.
export function releaseCandidate(version, releases, previous) {
  const unpublished = planRelease(version, releases)
  return unpublished && previous !== null && previous !== version
}

async function readPackages(root) {
  return Promise.all(['package.json', 'apps/desktop/package.json', 'package-lock.json']
    .map(async file => [file, JSON.parse(await fs.readFile(path.join(root, file), 'utf8'))]))
}
export async function readVersion(root = ROOT) {
  const [[, top], [, desktop], [, lock]] = await readPackages(root)
  const version = validateVersion(desktop.version)
  if ([top.version, lock.version, lock.packages[''].version, lock.packages['apps/desktop'].version]
    .some(v => v !== version)) throw new Error('Package and lockfile versions differ; run npm run version:release -- <version>')
  return version
}
export async function setVersion(version, root = ROOT) {
  validateVersion(version)
  const entries = await readPackages(root)
  if (compareVersions(version, entries[1][1].version) <= 0) throw new Error('New version must increase')
  for (const [file, data] of entries) {
    data.version = version
    if (file === 'package-lock.json') {
      data.packages[''].version = version
      data.packages['apps/desktop'].version = version
    }
    await fs.writeFile(path.join(root, file), `${JSON.stringify(data, null, 2)}\n`)
  }
}

/// The installer's published name. Without a version, so that
/// releases/latest/download/<asset> stays a stable link.
export const INSTALLER = 'WeftCut-win-x64.exe'

/// Refuse a partial or stale release before creating a draft.
export async function validateAssets(directory) {
  const names = await fs.readdir(directory)
  const unexpected = names.find(name => name !== INSTALLER)
  if (unexpected) throw new Error(`Unexpected release asset: ${unexpected}`)
  if (!names.length || !(await fs.stat(path.join(directory, INSTALLER))).size) throw new Error(`Missing release asset: ${INSTALLER}`)
  return [path.join(directory, INSTALLER)]
}

/// What a user must do or know before updating to `version`, when that
/// version breaks something: docs/release-notes/<version>.md, or null.
export async function readUpgradeNotes(version, root = ROOT) {
  try { return (await fs.readFile(path.join(root, 'docs', 'release-notes', `${version}.md`), 'utf8')).trim() }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

// Prepended to every release's generated changelog (gh puts --notes ahead of
// the notes it generates), after the version's upgrade notes when it has any.
export function releaseNotes(upgrade = null) {
  return [
    ...(upgrade ? [upgrade, ''] : []),
    '## Install',
    '',
    `Windows 10 or newer, 64-bit: run \`${INSTALLER}\`. To update, run the new version's installer over the old one.`,
    '',
  ].join('\n')
}

function gh(args) {
  return execFileSync('gh', [...args, '--repo', process.env.GITHUB_REPOSITORY], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}
function listReleases() {
  return JSON.parse(gh(['release', 'list', '--limit', '1000', '--json', 'tagName,isDraft']))
}
// The desktop version at the commit this push replaced. Read through the API
// rather than git: the checkout is shallow and holds only the pushed commit.
function versionBefore(sha) {
  if (!/^[a-f0-9]{40}$/.test(sha ?? '') || /^0+$/.test(sha)) return null
  const raw = execFileSync('gh', ['api', '-H', 'Accept: application/vnd.github.raw+json',
    `repos/${process.env.GITHUB_REPOSITORY}/contents/apps/desktop/package.json?ref=${sha}`], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
  return JSON.parse(raw).version
}
async function main() {
  const [command, arg] = process.argv.slice(2)
  if (command === 'version') return setVersion(arg)
  const version = await readVersion()
  if (command === 'validate') {
    const upgrade = await readUpgradeNotes(version)
    return console.log(`Release version: ${version}${upgrade ? ' (with upgrade notes)' : ''}`)
  }
  if (!process.env.GITHUB_REPOSITORY) throw new Error('GITHUB_REPOSITORY is required')
  if (command === 'plan') {
    const previous = versionBefore(process.env.BEFORE_SHA)
    const publish = releaseCandidate(version, listReleases(), previous)
    await fs.appendFile(process.env.GITHUB_OUTPUT, `version=${version}\npublish=${publish}\n`)
    console.log(`${version}: ${publish ? 'publish after all CI gates pass'
      : previous === version ? 'this push does not change the version' : 'not a release candidate'}`)
    return
  }
  if (command !== 'publish') throw new Error(`Unknown release command: ${command}`)
  if (!/^[a-f0-9]{40}$/.test(process.env.GITHUB_SHA ?? '')) throw new Error('GITHUB_SHA is required')
  const files = await validateAssets(path.resolve(arg))
  const releases = listReleases()
  if (!planRelease(version, releases)) return console.log(`${version} already published; leaving it untouched`)
  const tag = `v${version}`
  if (releases.some(r => r.tagName === tag)) {
    const draft = JSON.parse(gh(['release', 'view', tag, '--json', 'targetCommitish']))
    if (draft.targetCommitish !== process.env.GITHUB_SHA) throw new Error('Existing draft belongs to another commit; remove the draft before retrying')
  } else {
    // A pre-existing tag could point at a different commit. Refuse it; this
    // pipeline owns its version tags, created with the draft at this exact SHA.
    const remote = execFileSync('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`], { encoding: 'utf8' }).trim()
    if (remote) throw new Error(`Tag ${tag} already exists without a matching draft`)
    gh(['release', 'create', tag, '--target', process.env.GITHUB_SHA, '--draft', '--title', `WeftCut ${version}`,
      '--generate-notes', '--notes', releaseNotes(await readUpgradeNotes(version))])
  }
  gh(['release', 'upload', tag, ...files, '--clobber'])
  gh(['release', 'edit', tag, '--draft=false', '--latest'])
  console.log(`Published ${tag}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
