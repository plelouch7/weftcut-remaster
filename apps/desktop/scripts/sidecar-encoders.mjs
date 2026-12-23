// The ffmpeg that ships has every encoder export can select on this OS, and the
// ones a recording is finished with. stage.mjs refuses to package one without.
//
// Export's requirement is sidecar-encoders.json, one list of groups per OS; a
// group is met by any one of its encoders. It is derived from the export encoder
// catalog (native/src/export/encoder_registry.rs) and held to it by the Rust
// test `sidecar_encoder_requirement_matches_the_registry`, which prints the
// replacement file when they differ. A recording's needs are not in that
// catalog, so they are listed here (main/recording.ts `finishAudioArguments`).
//
// It lists the encoders of the binary itself rather than reading manifest.json,
// which fetch-ffmpeg.mjs keeps from an earlier fetch.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const LABEL = '[encoders]'

export const REQUIREMENT = JSON.parse(readFileSync(new URL('./sidecar-encoders.json', import.meta.url), 'utf8'))

/** What finishing a recording needs on every OS beyond export's encoders. */
export const RECORDING_REQUIREMENT = [{ need: 'mp3 audio (recording with Video off)', anyOf: ['libmp3lame'] }]

/** Every group `platform`'s sidecar must meet; undefined for an OS export does not list. */
export function requirement(platform) {
  return REQUIREMENT[platform] && [...REQUIREMENT[platform], ...RECORDING_REQUIREMENT]
}

/** Encoder names in `ffmpeg -encoders` output: the second column of each row
 *  below the `------` divider (the rows above it are the flag legend). */
export function parseEncoderList(stdout) {
  const lines = stdout.split(/\r?\n/)
  const divider = lines.findIndex((line) => line.trim().startsWith('------'))
  if (divider < 0) throw new Error(`${LABEL} \`ffmpeg -encoders\` printed no encoder table.`)
  const names = new Set()
  for (const line of lines.slice(divider + 1)) {
    const [, name] = line.trim().split(/\s+/)
    if (name) names.add(name)
  }
  return names
}

/** Throws, naming each unmet group, unless `stdout` (an `ffmpeg -encoders`
 *  listing) meets every group `platform` requires. */
export function assertSidecarEncoders(platform, stdout) {
  const groups = requirement(platform)
  if (!groups) throw new Error(`${LABEL} sidecar-encoders.json has no requirement for ${platform}.`)
  const available = parseEncoderList(stdout)
  const missing = groups.filter((group) => !group.anyOf.some((name) => available.has(name)))
  if (missing.length > 0) {
    const lines = missing.map((group) => `  - ${group.need}: ${group.anyOf.join(' or ')}`)
    throw new Error(
      `${LABEL} the ${platform} ffmpeg sidecar lacks encoders export or recording uses:\n${lines.join('\n')}\n` +
        'Export would fail or fall back to another encoder, or a recording could not be finished. ' +
        'Pick a sidecar build that has them (fetch-ffmpeg.mjs), or change the encoder catalog and ' +
        'sidecar-encoders.json together.',
    )
  }
  return groups.length
}

/** Throws unless the ffmpeg at `bin` meets them. */
export function checkSidecarEncoders(bin, platform = process.platform) {
  assertSidecarEncoders(platform, execFileSync(bin, ['-hide_banner', '-encoders'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }))
}
