// `audio.eq` — three bands: a low shelf, one movable mid bell, a high shelf.
// See ADR 0063 and docs/audio.md § Clip effects.

import type { AudioEffectDescriptor } from "./catalog";
import { reqParam } from "./graph";

const LOW_SHELF_HZ = 120;
const HIGH_SHELF_HZ = 8_000;

export const EQUALIZER: AudioEffectDescriptor = {
  kind: "audio.eq",
  version: 1,
  nameI18nKey: "effects.audio_eq.name",
  descI18nKey: "effects.audio_eq.desc",
  category: "audio",
  params: {
    low: { default: 0, range: [-18, 18], step: 0.5, unit: "dB" },
    mid: { default: 0, range: [-18, 18], step: 0.5, unit: "dB" },
    mid_freq: { default: 1_500, range: [200, 8_000], step: 50, unit: "Hz" },
    high: { default: 0, range: [-18, 18], step: 0.5, unit: "dB" },
  },
  isComplete: () => true,
  measurements: () => [],

  buildStage: (params, labels) =>
    `[${labels.in}]lowshelf=f=${LOW_SHELF_HZ}:g=${reqParam(params, "low").toFixed(3)},` +
    `equalizer=f=${reqParam(params, "mid_freq").toFixed(3)}:t=q:w=1:g=${reqParam(params, "mid").toFixed(3)},` +
    `highshelf=f=${HIGH_SHELF_HZ}:g=${reqParam(params, "high").toFixed(3)}[${labels.out}]`,
};
