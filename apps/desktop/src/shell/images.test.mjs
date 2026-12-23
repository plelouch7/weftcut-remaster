import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { nativeImage } from './images.ts'

const bitmap = nativeImage.createFromBitmap(Buffer.from([0, 0, 255, 255, 10, 20, 30, 40, 0, 0, 0, 0, 255, 255, 255, 255]), { width: 2, height: 2 })

void test('a bitmap survives PNG, alpha included', () => {
  const back = nativeImage.createFromBuffer(bitmap.toPNG())
  assert.deepEqual(back.getSize(), { width: 2, height: 2 })
  back.toBitmap().forEach((value, i) => assert.ok(Math.abs(value - bitmap.toBitmap()[i]) <= 1))
})

void test('a filtered PNG from another encoder decodes', () => {
  const image = nativeImage.createFromBuffer(readFileSync(new URL('../../src-tauri/icons/128x128.png', import.meta.url)))
  assert.deepEqual(image.getSize(), { width: 128, height: 128 })
  assert.ok(image.toBitmap().some(value => value > 0))
})

void test('a crop takes its own pixels and a resize their mean', () => {
  assert.deepEqual([...bitmap.crop({ x: 1, y: 0, width: 1, height: 1 }).toBitmap()], [10, 20, 30, 40])
  assert.deepEqual([...bitmap.resize({ width: 1, height: 1 }).toBitmap()], [66, 69, 135, 138])
})

void test('bytes that are no picture are an empty one', () => {
  assert.equal(nativeImage.createFromBuffer(Buffer.from('nope')).isEmpty(), true)
})
