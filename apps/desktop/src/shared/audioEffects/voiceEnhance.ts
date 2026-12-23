// `audio.voice_enhance` — a tone shape for speech: rumble out, body, presence, air.
// See ADR 0063 and docs/audio.md § Clip effects.

import type { AudioEffectDescriptor } from "./catalog";
import { reqParam } from "./graph";

const RUMBLE_HZ = 70;
const WARMTH_HZ = 180;
const CLARITY_HZ = 3_500;
const AIR_HZ = 10_000;

export const VOICE_ENHANCE: AudioEffectDescriptor = {
  kind: "audio.voice_enhance",
  version: 1,
  nameI18nKey: "effects.audio_voice_enhance.name",
  descI18nKey: "effects.audio_voice_enhance.desc",
  category: "audio",
  params: {
    warmth: { default: 2, range: [-12, 12], step: 0.5, unit: "dB" },
    clarity: { default: 4, range: [-12, 12], step: 0.5, unit: "dB" },
    air: { default: 2, range: [-12, 12], step: 0.5, unit: "dB" },
  },
  isComplete: () => true,
  measurements: () => [],

  buildStage: (params, labels) =>
    `[${labels.in}]highpass=f=${RUMBLE_HZ},` +
    `equalizer=f=${WARMTH_HZ}:t=q:w=1:g=${reqParam(params, "warmth").toFixed(3)},` +
    `equalizer=f=${CLARITY_HZ}:t=q:w=0.8:g=${reqParam(params, "clarity").toFixed(3)},` +
    `highshelf=f=${AIR_HZ}:g=${reqParam(params, "air").toFixed(3)}[${labels.out}]`,
};
