// `audio.deesser` — a compressor on the sibilant band alone.
// See ADR 0063 and docs/audio.md § Clip effects.

import type { AudioEffectDescriptor } from "./catalog";
import { reqParam } from "./graph";

export const DEESSER: AudioEffectDescriptor = {
  kind: "audio.deesser",
  version: 1,
  nameI18nKey: "effects.audio_deesser.name",
  descI18nKey: "effects.audio_deesser.desc",
  category: "audio",
  params: {
    frequency: { default: 5_500, range: [3_000, 10_000], step: 100, unit: "Hz" },
    threshold: { default: -30, range: [-60, 0], step: 1, unit: "dB" },
    ratio: { default: 6, range: [1, 20], step: 0.5 },
  },
  isComplete: () => true,
  measurements: () => [],

  /// Split-band rather than ffmpeg's `deesser`, whose options are unitless: this
  /// threshold is a level and this frequency is in Hz.
  buildStage(params, labels) {
    const lo = `${labels.tag}lo`;
    const hi = `${labels.tag}hi`;
    const c = `${labels.tag}c`;
    return (
      `[${labels.in}]acrossover=split=${reqParam(params, "frequency").toFixed(3)}:order=4th[${lo}][${hi}];` +
      `[${hi}]acompressor=threshold=${reqParam(params, "threshold").toFixed(3)}dB` +
      `:ratio=${reqParam(params, "ratio").toFixed(3)}:attack=1:release=60[${c}];` +
      `[${lo}][${c}]amix=inputs=2:normalize=0[${labels.out}]`
    );
  },
};
