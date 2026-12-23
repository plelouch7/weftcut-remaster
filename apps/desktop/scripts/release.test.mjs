import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { INSTALLER, validateVersion, planRelease, releaseCandidate, setVersion, readVersion, validateAssets, releaseNotes, readUpgradeNotes } from './release.mjs'

test('only increasing, unpublished stable versions can be released', () => {
  for (const bad of ['0.1.001', 'v0.1.1', '0.1.1-beta.1', '0.1.1+001', '1.2', null]) {
    assert.throws(() => validateVersion(bad))
  }
  assert.equal(planRelease('0.0.0', []), false)
  assert.equal(planRelease('0.1.1', []), true)
  assert.equal(planRelease('0.1.1', [{ tagName: 'v0.1.1', isDraft: true }]), true)
  assert.equal(planRelease('0.1.1', [{ tagName: 'v0.1.1', isDraft: false }]), false)
  assert.equal(planRelease('0.1.10', [{ tagName: 'v0.1.9', isDraft: false }]), true)
  assert.throws(() => planRelease('0.1.1', [{ tagName: 'v0.1.2', isDraft: false }]))
})

test('only the push that changes the version is a release candidate', () => {
  assert.equal(releaseCandidate('0.1.1', [], '0.1.0'), true)
  // A later push on an unpublished version does not retry it, with or without
  // a draft left by the failed attempt.
  assert.equal(releaseCandidate('0.1.1', [], '0.1.1'), false)
  assert.equal(releaseCandidate('0.1.1', [{ tagName: 'v0.1.1', isDraft: true }], '0.1.1'), false)
  assert.equal(releaseCandidate('0.1.1', [{ tagName: 'v0.1.1', isDraft: false }], '0.1.0'), false)
  assert.equal(releaseCandidate('0.1.1', [], null), false)
  // A push that does not bump still refuses a version below a published one.
  assert.throws(() => releaseCandidate('0.1.1', [{ tagName: 'v0.1.2', isDraft: false }], '0.1.1'))
})

test('version command keeps both packages and all lockfile version entries in sync', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'weftcut-version-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await fs.mkdir(path.join(root, 'apps/desktop'), { recursive: true })
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ version: '0.0.0' }))
  await fs.writeFile(path.join(root, 'apps/desktop/package.json'), JSON.stringify({ version: '0.0.0' }))
  await fs.writeFile(path.join(root, 'package-lock.json'), JSON.stringify({ version: '0.0.0', packages: {
    '': { version: '0.0.0' }, 'apps/desktop': { version: '0.0.0' },
  } }))
  await setVersion('0.1.1', root)
  assert.equal(await readVersion(root), '0.1.1')
  await assert.rejects(setVersion('0.1.1', root))
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ version: '0.1.2' }))
  await assert.rejects(readVersion(root), /versions differ/)
})

test('a release is the installer and nothing else', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'weftcut-release-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await assert.rejects(validateAssets(dir), /Missing release asset/)
  await fs.writeFile(path.join(dir, INSTALLER), '')
  await assert.rejects(validateAssets(dir), /Missing release asset/)
  await fs.writeFile(path.join(dir, INSTALLER), 'installer')
  assert.deepEqual(await validateAssets(dir), [path.join(dir, INSTALLER)])
  await fs.writeFile(path.join(dir, 'WeftCut-win-arm64.exe'), 'installer')
  await assert.rejects(validateAssets(dir), /Unexpected release asset/)
})
test('release notes name the installer, without a version', () => {
  assert.ok(releaseNotes().includes(INSTALLER))
  assert.doesNotMatch(INSTALLER, /\d+\.\d+/)
})
test('a version\'s upgrade notes come first, and a version without them gets the install steps alone', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'release-notes-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await fs.mkdir(path.join(root, 'docs', 'release-notes'), { recursive: true })
  await fs.writeFile(path.join(root, 'docs', 'release-notes', '2.0.0.md'), '## Upgrading\n\nCopy the new config.\n')
  const upgrade = await readUpgradeNotes('2.0.0', root)
  assert.equal(upgrade, '## Upgrading\n\nCopy the new config.')
  const notes = releaseNotes(upgrade)
  assert.ok(notes.indexOf('## Upgrading') < notes.indexOf('## Install'))
  assert.equal(await readUpgradeNotes('2.0.1', root), null)
  assert.ok(releaseNotes(null).startsWith('## Install'))
})
