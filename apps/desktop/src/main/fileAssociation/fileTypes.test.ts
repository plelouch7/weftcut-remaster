// tauri.conf.json cannot import fileTypes.ts, so it carries the owned types as
// copies; this holds each copy to the table.
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { OWNED_FILE_TYPES } from './fileTypes.js'

const { bundle } = JSON.parse(readFileSync(new URL('../../../src-tauri/tauri.conf.json', import.meta.url), 'utf8'))

it('the installer registers each owned type once', () => {
  expect(bundle.fileAssociations).toHaveLength(OWNED_FILE_TYPES.length)
  for (const type of OWNED_FILE_TYPES)
    expect(bundle.fileAssociations).toContainEqual({ ext: [type.ext], name: type.progId, description: type.description, mimeType: type.mime })
})
