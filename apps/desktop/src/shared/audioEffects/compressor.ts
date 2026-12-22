// `audio.compressor` — ffmpeg `acompressor`.
// See ADR 0063 and docs/audio.md § Clip effects.

import type { AudioEffectDescriptor } from "./catalog";
import { reqParam } from "./graph";

export const COMPRESSOR: AudioEffectDescriptor = {
  kind: "audio.compressor",
  version: 1,
  nameI18nKey: "effects.audio_compressor.name",
  descI18nKey: "effects.audio_compressor.desc",
  category: "audio",
  params: {
    threshold: { default: -20, range: [-60, 0], step: 1, unit: "dB" },
    ratio: { default: 3, range: [1, 20], step: 0.5 },
    attack: { default: 10, range: [1, 200], step: 1, unit: "ms" },
    release: { default: 200, range: [10, 2_000], step: 10, unit: "ms" },
    makeup: { default: 0, range: [0, 24], step: 0.5, unit: "dB" },
  },
  isComplete: () => true,
  measurements: () => [],

  /// `threshold` and `makeup` are linear amplitudes to the filter; the `dB`
  /// suffix makes ffmpeg's option parser convert them.
  buildStage: (params, labels) =>
    `[${labels.in}]acompressor=threshold=${reqParam(params, "threshold").toFixed(3)}dB` +
    `:ratio=${reqParam(params, "ratio").toFixed(3)}` +
    `:attack=${reqParam(params, "attack").toFixed(3)}` +
    `:release=${reqParam(params, "release").toFixed(3)}` +
    `:makeup=${reqParam(params, "makeup").toFixed(3)}dB[${labels.out}]`,
};
