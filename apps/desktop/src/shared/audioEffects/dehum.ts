// `audio.dehum` — narrow cuts at the mains frequency and its harmonics.
// See ADR 0063 and docs/audio.md § Clip effects.

import type { AudioEffectDescriptor } from "./catalog";
import { reqParam } from "./graph";

/// Constant in Hz, not in octaves, so a high harmonic's cut takes no more of the
/// voice than the fundamental's.
const NOTCH_WIDTH_HZ = 4;

export const DEHUM: AudioEffectDescriptor = {
  kind: "audio.dehum",
  version: 1,
  nameI18nKey: "effects.audio_dehum.name",
  descI18nKey: "effects.audio_dehum.desc",
  category: "audio",
  params: {
    frequency: { default: 50, range: [50, 60], step: 10, unit: "Hz" },
    harmonics: { default: 4, range: [1, 10], step: 1 },
    reduction: { default: 30, range: [6, 60], step: 1, unit: "dB" },
  },
  isComplete: () => true,
  measurements: () => [],

  buildStage(params, labels) {
    const base = reqParam(params, "frequency");
    const gain = -reqParam(params, "reduction");
    const cuts = Array.from(
      { length: Math.round(reqParam(params, "harmonics")) },
      (_, i) =>
        `equalizer=f=${(base * (i + 1)).toFixed(3)}:t=h:w=${NOTCH_WIDTH_HZ}:g=${gain.toFixed(3)}`,
    );
    return `[${labels.in}]${cuts.join(",")}[${labels.out}]`;
  },
};
