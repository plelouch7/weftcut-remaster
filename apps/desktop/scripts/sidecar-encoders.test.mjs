import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertSidecarEncoders, requirement } from './sidecar-encoders.mjs'

const PLATFORMS = ['linux', 'darwin', 'win32']

/// `ffmpeg -encoders` output listing `names`, legend included.
function listing(names) {
  const legend = [' V..... = Video', ' A..... = Audio', ' .....D = Supports direct rendering method 1']
  const rows = names.map((name) => ` V....D ${name.padEnd(20)} ${name} encoder`)
  return ['Encoders:', ...legend, ' ------', ...rows, ''].join('\n')
}

/// Every encoder `platform` requires, taking the first of each any-of group.
function complete(platform) {
  return requirement(platform).map((group) => group.anyOf[0])
}

test('a sidecar with every required encoder passes on every OS', () => {
  for (const platform of PLATFORMS) assertSidecarEncoders(platform, listing(complete(platform)))
})

test('a missing encoder is refused, naming it', () => {
  for (const platform of PLATFORMS) {
    const names = complete(platform).filter((name) => name !== 'libx265')
    assert.throws(() => assertSidecarEncoders(platform, listing(names)), /hevc \(software\): libx265/s)
  }
})

test('a sidecar without MP3 is refused: a recording with Video off could not be finished', () => {
  for (const platform of PLATFORMS) {
    const names = complete(platform).filter((name) => name !== 'libmp3lame')
    assert.throws(() => assertSidecarEncoders(platform, listing(names)), /mp3 audio \(recording with Video off\): libmp3lame/)
  }
})

test('a missing hardware encoder is refused instead of falling back to software', () => {
  const names = complete('win32').filter((name) => name !== 'hevc_amf')
  assert.throws(() => assertSidecarEncoders('win32', listing(names)), /hevc \(amf\): hevc_amf/)
})

test('either AV1 software library meets the AV1 requirement', () => {
  for (const platform of PLATFORMS) {
    const others = complete(platform).filter((name) => name !== 'libsvtav1')
    assertSidecarEncoders(platform, listing([...others, 'libaom-av1']))
    assertSidecarEncoders(platform, listing([...others, 'libsvtav1']))
    assert.throws(() => assertSidecarEncoders(platform, listing(others)), /av1 \(software\): libsvtav1 or libaom-av1/)
  }
})

test('an encoder name is matched whole, not by prefix', () => {
  const names = complete('darwin').map((name) => ({ libx264: 'libx264rgb', aac: 'aac_at' })[name] ?? name)
  assert.throws(
    () => assertSidecarEncoders('darwin', listing(names)),
    (error) => /h264 \(software\): libx264$/m.test(error.message) && /aac audio: aac$/m.test(error.message),
  )
})

test('output without an encoder table fails rather than passing as empty', () => {
  assert.throws(() => assertSidecarEncoders('linux', 'ffmpeg version n8.1\n'), /printed no encoder table/)
})
