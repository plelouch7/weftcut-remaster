// `audio.gate` — ffmpeg `agate`: turns down what is quieter than speech.
// See ADR 0063 and docs/audio.md § Clip effects.

import type { AudioEffectDescriptor } from "./catalog";
import { reqParam } from "./graph";

/// Steep enough that `reduction` alone says how far a pause drops.
const RATIO = 10;

export const GATE: AudioEffectDescriptor = {
  kind: "audio.gate",
  version: 1,
  nameI18nKey: "effects.audio_gate.name",
  descI18nKey: "effects.audio_gate.desc",
  category: "audio",
  params: {
    threshold: { default: -40, range: [-80, 0], step: 1, unit: "dB" },
    reduction: { default: 20, range: [0, 80], step: 1, unit: "dB" },
    attack: { default: 5, range: [1, 200], step: 1, unit: "ms" },
    release: { default: 250, range: [10, 2_000], step: 10, unit: "ms" },
  },
  isComplete: () => true,
  measurements: () => [],

  buildStage: (params, labels) =>
    `[${labels.in}]agate=threshold=${reqParam(params, "threshold").toFixed(3)}dB` +
    `:range=${(-reqParam(params, "reduction")).toFixed(3)}dB:ratio=${RATIO}` +
    `:attack=${reqParam(params, "attack").toFixed(3)}` +
    `:release=${reqParam(params, "release").toFixed(3)}[${labels.out}]`,
};
