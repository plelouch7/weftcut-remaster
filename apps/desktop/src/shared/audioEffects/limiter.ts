// `audio.limiter` — ffmpeg `alimiter`: more level under a hard ceiling.
// See ADR 0063 and docs/audio.md § Clip effects.

import type { AudioEffectDescriptor } from "./catalog";
import { reqParam } from "./graph";

export const LIMITER: AudioEffectDescriptor = {
  kind: "audio.limiter",
  version: 1,
  nameI18nKey: "effects.audio_limiter.name",
  descI18nKey: "effects.audio_limiter.desc",
  category: "audio",
  params: {
    gain: { default: 0, range: [0, 24], step: 0.5, unit: "dB" },
    ceiling: { default: -1, range: [-24, 0], step: 0.5, unit: "dB" },
    release: { default: 50, range: [1, 1_000], step: 1, unit: "ms" },
  },
  isComplete: () => true,
  measurements: () => [],

  /// LANDMINE: `level` defaults on and would raise the result back to 0 dB, and
  /// without `latency` the sound lands 5 ms late against the picture.
  buildStage: (params, labels) =>
    `[${labels.in}]alimiter=level_in=${reqParam(params, "gain").toFixed(3)}dB` +
    `:limit=${reqParam(params, "ceiling").toFixed(3)}dB` +
    `:release=${reqParam(params, "release").toFixed(3)}:level=0:latency=1[${labels.out}]`,
};
