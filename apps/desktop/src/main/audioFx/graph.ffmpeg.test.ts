// Real-ffmpeg smoke for the audio-effect filter graphs. Repo rule: anything
// that emits an ffmpeg graph is smoke-run through ffmpeg — a regex proves the
// string, only ffmpeg proves the graph PARSES, that `asendcmd`'s target
// resolves to the named `afftdn` instance, and that two stages' labels do not
// collide.
//
// Main-side, not beside the module it tests: src/shared/audioEffects/ is
// compiled without @types/node so the renderer cannot pick up a Node
// dependency, and this needs fs / child_process. The graph TEXT is pinned in
// src/shared/audioEffects/graph.test.ts.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SHIPPED_FFMPEG as FFMPEG, shippedFfmpegTitle } from '../testing/shippedFfmpeg'
import { AUDIO_FX_OUT_LABEL, buildFilterComplex, chainMeasurements, measurementKey, type BakeCtx } from '../../shared/audioEffects/graph'
import { CONFORM_SAMPLE_RATE } from '../../shared/audioEffects/conform'
import { AUDIO_EFFECTS, staticParams, type AudioEffectDescriptor, type AudioEffectEntry, type ChainEntry } from '../../shared/audioEffects/catalog'
import { DENOISE } from '../../shared/audioEffects/denoise'

const sp = (value: number) => ({ mode: 'Static' as const, value })

/** A chain entry built DIRECTLY, without `effectiveChain`: the fixture is
 *  0.1 s long, far shorter than the 0.25 s a real sample region needs, so the
 *  completeness gate would (correctly) drop it. */
function entry(params: Record<string, number>, descriptor: AudioEffectDescriptor = DENOISE): ChainEntry {
  const effect: AudioEffectEntry = {
    id: 'e1', kind: descriptor.kind, enabled: true,
    params: Object.fromEntries(Object.entries(params).map(([k, v]) => [k, sp(v)])),
  }
  return { effect, descriptor, params: staticParams(effect, descriptor) }
}

function ctxFor(chain: ChainEntry[], rmsDbfs: number | null): BakeCtx {
  const measurements: Record<string, number | null> = {}
  for (const req of chainMeasurements(chain)) measurements[measurementKey(req)] = rmsDbfs
  return { measurements }
}

const FIXTURE_FRAMES = CONFORM_SAMPLE_RATE / 10 // 0.1 s mono

/** 440 Hz tone under deterministic broadband noise — enough spectral content
 *  for afftdn to have something to subtract. Seeded LCG, no Math.random: a
 *  smoke test that fails only on some runs is worse than none. */
function fixtureBytes(): Uint8Array {
  const pcm = new Float32Array(FIXTURE_FRAMES)
  let seed = 0x2545f491
  for (let i = 0; i < FIXTURE_FRAMES; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    const noise = (seed / 0xffffffff) * 2 - 1
    pcm[i] = 0.02 * Math.sin((2 * Math.PI * 440 * i) / CONFORM_SAMPLE_RATE) + 0.002 * noise
  }
  return new Uint8Array(pcm.buffer)
}

function runGraph(ffmpeg: string, graph: string | null, label: string, input = fixtureBytes()): Float32Array {
  expect(graph, label).not.toBeNull()
  const dir = mkdtempSync(join(tmpdir(), 'weftcut-audiofx-'))
  try {
    const src = join(dir, 'in.f32')
    const dst = join(dir, 'out.f32')
    writeFileSync(src, input)
    const r = spawnSync(ffmpeg, [
      '-y', '-hide_banner', '-nostats', '-loglevel', 'error',
      '-f', 'f32le', '-ar', String(CONFORM_SAMPLE_RATE), '-ac', '1', '-i', src,
      '-filter_complex', graph as string,
      '-map', `[${AUDIO_FX_OUT_LABEL}]`,
      '-f', 'f32le', '-ar', String(CONFORM_SAMPLE_RATE), '-ac', '1', dst,
    ], { encoding: 'utf8' })
    const where = `${label}\ngraph: ${graph}\nstderr: ${r.stderr ?? ''}`
    expect(r.status, where).toBe(0)
    // Byte equality is the invariant the bake primitive asserts: the concat
    // pre-roll must come back off exactly, or the artifact no longer aligns 1:1
    // with the conform it replaces.
    const out = readFileSync(dst)
    expect(out.byteLength, where).toBe(input.byteLength)
    return new Float32Array(new Uint8Array(out).buffer)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe.skipIf(FFMPEG === null)(shippedFfmpegTitle('denoise graph through the shipped ffmpeg'), () => {
  it('one stage, region on the sample lattice', () => {
    // 0.02–0.06 s: both bounds are whole samples at 48 kHz.
    const chain = [entry({ profile_in_us: 20_000, profile_out_us: 60_000, strength: 12, margin: 8 })]
    runGraph(FFMPEG as string, buildFilterComplex(chain, ctxFor(chain, -34)), 'single denoise stage, aligned region')
  })

  // The regression case. One sample is 20.8333 µs and the region gesture stores
  // raw µs, so bounds off the lattice are the NORMAL case, not the edge one:
  // with second-valued trims ffmpeg rounded each bound on its own and the
  // output came back one sample (4 bytes) short of the input.
  it('one stage, region NOT on the sample lattice', () => {
    const chain = [entry({ profile_in_us: 20_007, profile_out_us: 60_011, strength: 12, margin: 8 })]
    runGraph(FFMPEG as string, buildFilterComplex(chain, ctxFor(chain, -34)), 'single denoise stage, unaligned region')
  })

  it('two stages: label and filter-instance uniqueness proven by ffmpeg', () => {
    const chain = [
      entry({ profile_in_us: 20_007, profile_out_us: 60_011, strength: 12, margin: 8 }),
      entry({ profile_in_us: 0, profile_out_us: 20_003, strength: 24, margin: 4 }),
    ]
    runGraph(FFMPEG as string, buildFilterComplex(chain, ctxFor(chain, -34)), 'two denoise stages')
  })
})

/** `seconds` of a mono sine whose amplitude is `amp(t)`. */
function tone(hz: number, seconds: number, amp: (t: number) => number): Uint8Array {
  const pcm = new Float32Array(CONFORM_SAMPLE_RATE * seconds)
  for (let i = 0; i < pcm.length; i++) {
    const t = i / CONFORM_SAMPLE_RATE
    pcm[i] = amp(t) * Math.sin(2 * Math.PI * hz * t)
  }
  return new Uint8Array(pcm.buffer)
}

function levelDb(pcm: Float32Array, fromS: number, toS: number): number {
  const span = pcm.subarray(fromS * CONFORM_SAMPLE_RATE, toS * CONFORM_SAMPLE_RATE)
  return 10 * Math.log10(span.reduce((sum, v) => sum + v * v, 0) / span.length)
}

describe.skipIf(FFMPEG === null)(shippedFfmpegTitle('EQ, compressor and normalize through the shipped ffmpeg'), () => {
  const run = (kind: string, params: Record<string, number>, input: Uint8Array) => {
    const chain = [entry(params, AUDIO_EFFECTS[kind])]
    return runGraph(FFMPEG as string, buildFilterComplex(chain, ctxFor(chain, null)), `${kind} ${JSON.stringify(params)}`, input)
  }

  // Every bound of every param: a value the inspector offers must be one the
  // filter takes, or the bake fails on a legal setting.
  it('accepts both ends of every param range, at the input length', () => {
    for (const kind of ['audio.eq', 'audio.compressor', 'audio.normalize']) {
      const specs = Object.entries(AUDIO_EFFECTS[kind]!.params)
      for (const end of [0, 1] as const) {
        run(kind, Object.fromEntries(specs.map(([k, s]) => [k, s.range[end]])), fixtureBytes())
      }
    }
  })

  it('chains all four kinds', () => {
    const chain = [
      entry({ profile_in_us: 0, profile_out_us: 40_000 }),
      ...['audio.eq', 'audio.compressor', 'audio.normalize'].map((k) => entry({}, AUDIO_EFFECTS[k])),
    ]
    runGraph(FFMPEG as string, buildFilterComplex(chain, ctxFor(chain, -34)), 'all four kinds')
  })

  it('EQ moves the band it names and leaves the others', () => {
    const change = (hz: number, params: Record<string, number>) => {
      const input = tone(hz, 1, () => 0.1)
      return levelDb(run('audio.eq', params, input), 0.5, 1) - levelDb(new Float32Array(input.buffer as ArrayBuffer), 0.5, 1)
    }
    expect(change(40, { low: 12 })).toBeGreaterThan(9)
    expect(Math.abs(change(4_000, { low: 12 }))).toBeLessThan(1)
    expect(change(1_000, { mid: -12, mid_freq: 1_000 })).toBeLessThan(-9)
    expect(change(16_000, { high: 12 })).toBeGreaterThan(9)
    expect(Math.abs(change(1_000, {}))).toBeLessThan(0.1)
  })

  it('the compressor narrows the gap between loud and quiet', () => {
    const input = tone(1_000, 4, (t) => (t < 2 ? 0.01 : 0.8))
    const out = run('audio.compressor', { threshold: -20, ratio: 4 }, input)
    const gap = (pcm: Float32Array) => levelDb(pcm, 3, 4) - levelDb(pcm, 1, 2)
    expect(gap(out)).toBeLessThan(gap(new Float32Array(input.buffer as ArrayBuffer)) - 6)
  })

  it('normalize brings a quiet and a loud take to one level, moved by the target', () => {
    const level = (amp: number, target: number) => levelDb(run('audio.normalize', { target }, tone(1_000, 5, () => amp)), 1, 4)
    const quiet = level(0.01, -16)
    expect(Math.abs(quiet - level(0.5, -16))).toBeLessThan(1)
    expect(Math.abs(quiet - level(0.01, -22) - 6)).toBeLessThan(1)
  })
})
