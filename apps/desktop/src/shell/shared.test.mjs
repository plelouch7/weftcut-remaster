import assert from 'node:assert/strict'
import test from 'node:test'
import { decode, encode } from './codec.ts'
import { SHARED_MIN, SharedLane } from './shared.ts'

const ends = size => {
  const memory = new Uint8Array(size)
  return [SharedLane.over(memory, 'host'), SharedLane.over(memory, 'page')]
}
const part = (fill, length = SHARED_MIN) => new Uint8Array(length).fill(fill)

void test('a large part crosses beside the message, a small one inside it, both ways', () => {
  const [host, page] = ends(4 * SHARED_MIN)
  for (const [from, to] of [[host, page], [page, host]]) {
    const message = encode(['x', part(5), new Uint8Array([1, 2])], from)
    assert.ok(message.byteLength < 1024)
    const [, large, small] = decode(message, to)
    assert.deepEqual(large, part(5))
    assert.equal(large.buffer.byteLength, SHARED_MIN)
    assert.deepEqual([...small], [1, 2])
    assert.equal(to.taken(), 1)
    assert.equal(to.taken(), 0)
  }
})

void test('a part that finds no room goes in the message', () => {
  const [host, page] = ends(2 * SHARED_MIN)
  const first = encode(part(1), host)
  const second = encode(part(2), host)
  assert.ok(second.byteLength > SHARED_MIN)
  assert.deepEqual(decode(second, page), part(2))
  assert.deepEqual(decode(first, page), part(1))
})

void test('no part is written over before the reader has taken it', () => {
  const [host, page] = ends(2 * 5 * SHARED_MIN)
  const waiting = []
  let seed = 1, shared = 0
  const random = n => (seed = (seed * 48271) % 0x7fffffff) % n
  for (let i = 0; i < 400; i++) {
    if (waiting.length < 4 && random(2)) {
      const sent = part(i % 251, SHARED_MIN + random(SHARED_MIN))
      const message = encode(sent, host)
      if (message.byteLength < 1024) shared++
      waiting.push({ sent, message })
    } else if (waiting.length) {
      const { sent, message } = waiting.shift()
      assert.ok(Buffer.from(sent.buffer).equals(Buffer.from(decode(message, page).buffer)), `message ${i}`)
      host.release(page.taken())
    }
  }
  assert.ok(shared > 100, `${shared} shared`)
})

void test('a message that cannot be sent holds no room', () => {
  const [host] = ends(2 * SHARED_MIN)
  assert.throws(() => encode([part(1), () => {}], host), /could not be cloned/)
  assert.ok(encode(part(1), host).byteLength < 1024)
})
