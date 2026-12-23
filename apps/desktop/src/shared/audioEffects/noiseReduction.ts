// `audio.noise_reduction` — ffmpeg `afftdn` against a white profile, with no
// sampled region. `audio.denoise` is the one that learns the noise.
// See ADR 0063 and docs/audio.md § Clip effects.

import type { AudioEffectDescriptor } from "./catalog";
import { reqParam } from "./graph";

export const NOISE_REDUCTION: AudioEffectDescriptor = {
  kind: "audio.noise_reduction",
  version: 1,
  nameI18nKey: "effects.audio_noise_reduction.name",
  descI18nKey: "effects.audio_noise_reduction.desc",
  category: "audio",
  params: {
    strength: { default: 12, range: [1, 40], step: 1, unit: "dB" },
    floor: { default: -45, range: [-80, -20], step: 1, unit: "dB" },
  },
  isComplete: () => true,
  measurements: () => [],

  /// The floor is the user's, not `tn=1`'s: `afftdn`'s own tracking leaves noise
  /// louder than its starting floor untouched.
  buildStage: (params, labels) =>
    `[${labels.in}]afftdn=nr=${reqParam(params, "strength").toFixed(3)}` +
    `:nf=${reqParam(params, "floor").toFixed(3)}[${labels.out}]`,
};
