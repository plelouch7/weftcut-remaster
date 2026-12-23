import assert from 'node:assert/strict'
import test from 'node:test'
import { decode, encode } from './codec.ts'

const roundTrip = value => decode(encode(value))

void test('a message keeps every kind of value structured clone keeps', () => {
  const value = {
    text: 'é漢', none: null, missing: undefined, nan: NaN, inf: -Infinity, big: 12n,
    date: new Date(5), map: new Map([['a', { b: 1 }]]), set: new Set([1, 'x']),
    list: [1, undefined, { deep: [true] }], $: 'a key that looks like a tag',
  }
  assert.deepEqual(roundTrip(value), value)
  assert.ok('missing' in roundTrip(value))
})

void test('binary parts keep their type, bytes and neighbours, from any offset', () => {
  const samples = new Float32Array([1.5, -2])
  const [bytes, floats, buffer, node] = roundTrip([new Uint8Array([1, 2, 3]).subarray(1), samples, new Uint8Array([9]).buffer, Buffer.from('ab')])
  assert.deepEqual([...bytes], [2, 3])
  assert.deepEqual(floats, samples)
  assert.deepEqual([...new Uint8Array(buffer)], [9])
  assert.equal(node.constructor, Uint8Array)

  const message = encode(samples)
  const shifted = new Uint8Array(message.byteLength + 3)
  shifted.set(message, 3)
  assert.deepEqual(decode(shifted.subarray(3)), samples)
})

void test('a decoded byte array owns its buffer, so it can be transferred', () => {
  const [a, b] = roundTrip([new Uint8Array(4), new Uint8Array(4)])
  assert.notEqual(a.buffer, b.buffer)
  assert.equal(a.buffer.byteLength, 4)
})

void test('the wire cannot set a prototype, and a function does not cross', () => {
  const value = roundTrip(JSON.parse('{"__proto__":{"admin":true}}'))
  assert.equal(value.admin, undefined)
  assert.throws(() => encode({ f() {} }), /could not be cloned/)
})
