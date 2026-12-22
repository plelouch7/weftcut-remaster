// `audio.normalize` — ffmpeg `loudnorm` (EBU R128) to a target loudness.
// See ADR 0063 and docs/audio.md § Clip effects.

import type { AudioEffectDescriptor } from "./catalog";
import { CONFORM_SAMPLE_RATE } from "./conform";
import { reqParam } from "./graph";

export const NORMALIZE: AudioEffectDescriptor = {
  kind: "audio.normalize",
  version: 1,
  nameI18nKey: "effects.audio_normalize.name",
  descI18nKey: "effects.audio_normalize.desc",
  category: "audio",
  params: {
    target: { default: -16, range: [-30, -9], step: 0.5, unit: "LUFS" },
    peak: { default: -1.5, range: [-9, 0], step: 0.5, unit: "dB" },
  },
  isComplete: () => true,
  measurements: () => [],

  /// One pass, so it measures whatever the stages BEFORE it produced; a gain
  /// derived from a conform measurement would ignore them.
  ///
  /// LANDMINE: `loudnorm` answers at 192 kHz, and without the `aresample` the
  /// bake has four times its frames and the primitive refuses it.
  buildStage: (params, labels) =>
    `[${labels.in}]loudnorm=I=${reqParam(params, "target").toFixed(3)}` +
    `:TP=${reqParam(params, "peak").toFixed(3)},` +
    `aresample=${CONFORM_SAMPLE_RATE}[${labels.out}]`,
};
