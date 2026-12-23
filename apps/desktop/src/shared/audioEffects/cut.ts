// `audio.cut` — low cut and high cut, 24 dB per octave each: rumble and
// plosives below the voice, hiss above it, or a telephone band.
// See ADR 0063 and docs/audio.md § Clip effects.

import type { AudioEffectDescriptor } from "./catalog";
import { reqParam } from "./graph";

export const CUT: AudioEffectDescriptor = {
  kind: "audio.cut",
  version: 1,
  nameI18nKey: "effects.audio_cut.name",
  descI18nKey: "effects.audio_cut.desc",
  category: "audio",
  params: {
    low_cut: { default: 80, range: [20, 1_000], step: 10, unit: "Hz" },
    high_cut: { default: 20_000, range: [1_000, 20_000], step: 100, unit: "Hz" },
  },
  isComplete: () => true,
  measurements: () => [],

  /// Each cut is two second-order filters in series.
  buildStage(params, labels) {
    const low = `highpass=f=${reqParam(params, "low_cut").toFixed(3)}`;
    const high = `lowpass=f=${reqParam(params, "high_cut").toFixed(3)}`;
    return `[${labels.in}]${low},${low},${high},${high}[${labels.out}]`;
  },
};
