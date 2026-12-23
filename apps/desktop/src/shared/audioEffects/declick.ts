// `audio.declick` — ffmpeg `adeclick`: clicks, crackle and mouth noise.
// See ADR 0063 and docs/audio.md § Clip effects.

import type { AudioEffectDescriptor } from "./catalog";
import { reqParam } from "./graph";

/// LANDMINE: near 1 the filter takes ordinary noise for clicks and its repair
/// cost explodes, so the bake never ends. Enforced in the graph as well, because
/// `range` only guides the inspector.
const MIN_THRESHOLD = 2;

export const DECLICK: AudioEffectDescriptor = {
  kind: "audio.declick",
  version: 1,
  nameI18nKey: "effects.audio_declick.name",
  descI18nKey: "effects.audio_declick.desc",
  category: "audio",
  params: {
    threshold: { default: 4, range: [MIN_THRESHOLD, 8], step: 0.5 },
  },
  isComplete: () => true,
  measurements: () => [],

  buildStage: (params, labels) =>
    `[${labels.in}]adeclick=t=${Math.max(MIN_THRESHOLD, reqParam(params, "threshold")).toFixed(3)}[${labels.out}]`,
};
