// tauri.conf.json and package.json cannot read cli/identity.json, so they carry
// its names as copies; this holds each copy to it. The `weftcut` binary finds
// and starts the app by these names (cli/launch.go, cli/profile.go).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { cliBinaryFile, identity } from './cli-identity.mjs'

const read = file => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'))
const shell = read('../src-tauri/tauri.conf.json')
const pkg = read('../package.json')

test('the shell is built under the identity names', () => {
  assert.equal(shell.identifier, identity.bundleId)
  assert.equal(shell.productName, identity.productName)
  // The binary looks for the app's executable beside its resources by this name.
  assert.equal(shell.mainBinaryName, identity.productName)
})

test('package.json carries the names the profile directory has had', () => {
  // The binary looks in both.
  assert.equal(pkg.productName, identity.productName)
  assert.equal(pkg.name, identity.packageName)
})

test('the binary file name is bare, with .exe on Windows alone', () => {
  assert.equal(cliBinaryFile('linux'), identity.binaryName)
  assert.equal(cliBinaryFile('darwin'), identity.binaryName)
  assert.equal(cliBinaryFile('win32'), `${identity.binaryName}.exe`)
  assert.doesNotMatch(identity.binaryName, /[\\/.]/)
})
