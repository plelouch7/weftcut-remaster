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

/** Several ffmpeg launches in one test outlast the default timeout on a loaded
 *  machine. */
const FFMPEG_LIVENESS_MS = 60_000

describe.skipIf(FFMPEG === null)(shippedFfmpegTitle('the region-free kinds through the shipped ffmpeg'), () => {
  const KINDS = Object.values(AUDIO_EFFECTS).filter((d) => !d.region).map((d) => d.kind)
  const run = (kind: string, params: Record<string, number>, input: Uint8Array) => {
    const chain = [entry(params, AUDIO_EFFECTS[kind])]
    return runGraph(FFMPEG as string, buildFilterComplex(chain, ctxFor(chain, null)), `${kind} ${JSON.stringify(params)}`, input)
  }

  // Every bound of every param: a value the inspector offers must be one the
  // filter takes, or the bake fails on a legal setting.
  it.each(KINDS)('%s accepts both ends of every param range, at the input length', (kind) => {
    const specs = Object.entries(AUDIO_EFFECTS[kind]!.params)
    for (const end of [0, 1] as const) {
      run(kind, Object.fromEntries(specs.map(([k, s]) => [k, s.range[end]])), fixtureBytes())
    }
  }, FFMPEG_LIVENESS_MS)

  it('chains every kind, twice over', () => {
    const chain = [
      entry({ profile_in_us: 0, profile_out_us: 40_000 }),
      ...[...KINDS, ...KINDS].map((k) => entry({}, AUDIO_EFFECTS[k])),
    ]
    runGraph(FFMPEG as string, buildFilterComplex(chain, ctxFor(chain, -34)), 'every kind')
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

  const samples = (input: Uint8Array) => new Float32Array(input.buffer as ArrayBuffer)
  /** `seconds` of a sum of partials and seeded noise. */
  const signal = (seconds: number, f: (t: number, noise: number) => number): Uint8Array => {
    let seed = 0x2545f491
    return new Uint8Array(Float32Array.from({ length: CONFORM_SAMPLE_RATE * seconds }, (_, i) => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return f(i / CONFORM_SAMPLE_RATE, (seed / 0xffffffff) * 2 - 1)
    }).buffer)
  }
  const sine = (hz: number, t: number) => Math.sin(2 * Math.PI * hz * t)
  /** Level of the `hz` partial alone, dB. */
  const partialDb = (pcm: Float32Array, hz: number, fromS: number, toS: number) => {
    let re = 0, im = 0
    const a = fromS * CONFORM_SAMPLE_RATE, b = toS * CONFORM_SAMPLE_RATE
    for (let i = a; i < b; i++) {
      const w = (2 * Math.PI * hz * i) / CONFORM_SAMPLE_RATE
      re += pcm[i]! * Math.cos(w); im += pcm[i]! * Math.sin(w)
    }
    return 20 * Math.log10((2 * Math.hypot(re, im)) / (b - a) + 1e-9)
  }
  const partialChange = (kind: string, params: Record<string, number>, hz: number, input: Uint8Array) =>
    partialDb(run(kind, params, input), hz, 1, 2) - partialDb(samples(input), hz, 1, 2)

  it('quick noise reduction lowers noise under its floor, at any level, and keeps the tone', () => {
    for (const noise of [0.003, 0.03]) {
      const input = signal(4, (t, n) => noise * n + (t >= 2 ? 0.2 * sine(440, t) : 0))
      const out = run('audio.noise_reduction', { strength: 20, floor: noise === 0.03 ? -30 : -45 }, input)
      expect(levelDb(out, 1, 2), `noise ${noise}`).toBeLessThan(levelDb(samples(input), 1, 2) - 10)
      expect(Math.abs(partialDb(out, 440, 3, 4) - partialDb(samples(input), 440, 3, 4))).toBeLessThan(1)
    }
  })

  it('hum removal cuts the mains frequency and as many harmonics as asked', () => {
    const input = signal(3, (t) => 0.1 * (sine(50, t) + sine(150, t) + sine(200, t) + sine(1_000, t)))
    const change = (hz: number) => partialChange('audio.dehum', { frequency: 50, harmonics: 3, reduction: 30 }, hz, input)
    expect(change(50)).toBeLessThan(-20)
    expect(change(150)).toBeLessThan(-20)
    expect(Math.abs(change(200))).toBeLessThan(1)
    expect(Math.abs(change(1_000))).toBeLessThan(1)
  })

  it('click removal takes a click out and leaves the sound around it', () => {
    const at = 1.5 * CONFORM_SAMPLE_RATE
    const pcm = samples(signal(3, (t) => 0.1 * sine(300, t)))
    pcm[at] = 0.9
    const out = run('audio.declick', {}, new Uint8Array(pcm.buffer))
    expect(Math.abs(out[at]!)).toBeLessThan(0.15)
    expect(Math.abs(partialDb(out, 300, 1, 2) - partialDb(pcm, 300, 1, 2))).toBeLessThan(0.5)
  })

  // The filter does not come back from noise at its own lowest threshold.
  it('click removal holds its lowest threshold whatever the project says', () => {
    const chain = [entry({ threshold: 1 }, AUDIO_EFFECTS['audio.declick'])]
    expect(buildFilterComplex(chain, ctxFor(chain, null))).toContain('adeclick=t=2.000')
  })

  it('low and high cut keep what is between them', () => {
    const input = signal(3, (t) => 0.1 * (sine(50, t) + sine(1_000, t) + sine(12_000, t)))
    const change = (hz: number) => partialChange('audio.cut', { low_cut: 300, high_cut: 3_400 }, hz, input)
    expect(change(50)).toBeLessThan(-24)
    expect(change(12_000)).toBeLessThan(-24)
    expect(Math.abs(change(1_000))).toBeLessThan(1)
  })

  it('the gate lowers pauses by its reduction and leaves speech', () => {
    const input = tone(1_000, 6, (t) => (t < 3 ? 0.001 : 0.3))
    const out = run('audio.gate', { threshold: -40, reduction: 20 }, input)
    expect(levelDb(out, 1, 3) - levelDb(samples(input), 1, 3)).toBeCloseTo(-20, 0)
    expect(Math.abs(levelDb(out, 4, 6) - levelDb(samples(input), 4, 6))).toBeLessThan(0.5)
  })

  it('the de-esser lowers loud sibilance alone', () => {
    const input = signal(3, (t) => 0.2 * (sine(500, t) + sine(8_000, t)))
    const change = (hz: number) => partialChange('audio.deesser', {}, hz, input)
    expect(change(8_000)).toBeLessThan(-6)
    expect(Math.abs(change(500))).toBeLessThan(0.5)
    const quiet = signal(3, (t) => 0.005 * sine(8_000, t))
    expect(Math.abs(partialChange('audio.deesser', {}, 8_000, quiet))).toBeLessThan(1)
  })

  it('the voice enhancer lifts presence and takes rumble out', () => {
    const input = signal(3, (t) => 0.05 * (sine(25, t) + sine(3_500, t)))
    const change = (hz: number) => partialChange('audio.voice_enhance', { clarity: 6 }, hz, input)
    expect(change(25)).toBeLessThan(-12)
    expect(change(3_500)).toBeGreaterThan(5)
  })

  it('the leveler brings a quiet passage toward a loud one', () => {
    const input = tone(1_000, 16, (t) => (t < 8 ? 0.05 : 0.5))
    const gap = (pcm: Float32Array) => levelDb(pcm, 13, 15) - levelDb(pcm, 1, 3)
    expect(gap(run('audio.leveler', {}, input))).toBeLessThan(gap(samples(input)) - 10)
  })

  it('pitch moves the tone by its semitones and keeps its time', () => {
    const input = tone(400, 3, (t) => (t >= 1 && t < 2 ? 0.2 : 0))
    for (const [semitones, hz] of [[12, 800], [-12, 200]] as const) {
      const out = run('audio.pitch', { semitones }, input)
      expect(partialDb(out, hz, 1.25, 1.75), `${semitones}`).toBeGreaterThan(-20)
      expect(partialDb(out, 400, 1.25, 1.75), `${semitones}`).toBeLessThan(-40)
      expect(levelDb(out, 0.25, 0.75), 'silence before').toBeLessThan(-60)
      expect(levelDb(out, 2.25, 2.75), 'silence after').toBeLessThan(-60)
    }
  })

  it('the limiter raises the level, never past its ceiling, and in time', () => {
    const input = tone(1_000, 3, (t) => (t < 1 ? 0 : t < 2 ? 0.1 : 0.9))
    const out = run('audio.limiter', { gain: 6, ceiling: -6 }, input)
    const ceiling = 10 ** (-6 / 20)
    expect(out.reduce((m, v) => Math.max(m, Math.abs(v)), 0)).toBeLessThanOrEqual(ceiling + 1e-3)
    expect(levelDb(out, 1.25, 1.75) - levelDb(samples(input), 1.25, 1.75)).toBeCloseTo(6, 0)
    const onset = (pcm: Float32Array) => pcm.findIndex((v) => Math.abs(v) > 0.01)
    expect(Math.abs(onset(out) - onset(samples(input)))).toBeLessThanOrEqual(2)
  })
})
