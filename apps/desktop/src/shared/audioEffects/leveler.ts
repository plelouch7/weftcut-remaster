// `audio.leveler` — ffmpeg `dynaudnorm`: brings quiet and loud sentences
// together by riding the gain slowly, where a compressor works on syllables.
// See ADR 0063 and docs/audio.md § Clip effects.

import type { AudioEffectDescriptor } from "./catalog";
import { reqParam } from "./graph";

/// `dynaudnorm` takes amplitudes.
const linear = (db: number) => (10 ** (db / 20)).toFixed(6);

export const LEVELER: AudioEffectDescriptor = {
  kind: "audio.leveler",
  version: 1,
  nameI18nKey: "effects.audio_leveler.name",
  descI18nKey: "effects.audio_leveler.desc",
  category: "audio",
  params: {
    peak: { default: -3, range: [-24, 0], step: 0.5, unit: "dB" },
    max_gain: { default: 15, range: [0, 40], step: 1, unit: "dB" },
  },
  isComplete: () => true,
  measurements: () => [],

  /// `max_gain` is what keeps a pause's noise from being raised to speech level.
  /// `b=1`: the default counts what lies outside the source as gain 1, which
  /// leaves its first and last seconds unlevelled.
  buildStage: (params, labels) =>
    `[${labels.in}]dynaudnorm=f=250:g=15:b=1:p=${linear(reqParam(params, "peak"))}` +
    `:m=${linear(reqParam(params, "max_gain"))}[${labels.out}]`,
};
